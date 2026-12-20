// SPDX-License-Identifier: MPL-2.0
/**
 * Task-first Home view for Lolly Work console (#/home and #/home?task=<id>).
 *
 * Kept intentionally separate from console/first-experience.js (which manages
 * the creator shell's first-use policy at #/first-use).
 *
 * Rollback: setting localStorage['lw-home-layout'] = 'legacy' or setting
 * session.console.views.home = false restores the legacy landing route
 * independently without touching navigation, Jump, or deep routes.
 */

import {
  defaultActionRegistry,
  normalizeAccessContext,
  resolveActionDestination,
  resolveActionHref,
} from './action-directory.js';
import { incidentReturn } from './team-audit.js';
import { svgIcon, wireCopyFeedback } from './spotlight.js';

export const HOME_LAYOUT_KEY = 'lw-home-layout';
const PINS_PREFIX = 'lw-home-pins:v1:';

const ROLE_NAMES = {
  owner: 'Owner',
  admin: 'Administrator',
  'brand-manager': 'Brand manager',
  approver: 'Reviewer',
  author: 'Author',
  viewer: 'Viewer',
  member: 'Member',
};

const DELEGATED_ADMIN_ACTIONS = [
  'programme.manage',
  'audit.export',
  'grant.edit',
  'policy.edit',
  'user.invite',
  'instance.config',
  'fleet.view',
  'telemetry.view',
];

/** Whether the task-first Home layout is enabled for this session. */
export function isTaskHomeEnabled(session, storage = safeLocalStorage()) {
  if (!session?.console) return false;
  if (session.console.views && session.console.views.home === false) return false;
  try {
    if (storage?.getItem(HOME_LAYOUT_KEY) === 'legacy') return false;
  } catch {
    // Ignore storage access errors in restricted browsing modes.
  }
  return true;
}

/** Human-readable current role label, recognizing delegated admin and support scopes. */
export function describeCurrentRole(rawCtx) {
  const ctx = normalizeAccessContext(rawCtx);
  const base = ctx.role || 'member';
  if (base === 'owner' || base === 'admin' || base === 'brand-manager' || base === 'approver' || base === 'author' || base === 'viewer') {
    return ROLE_NAMES[base];
  }
  if (DELEGATED_ADMIN_ACTIONS.some((action) => ctx.canAction(action))) {
    return 'Delegated administrator';
  }
  if (ctx.canAction('message.send') || ctx.canAction('support.help')) {
    return 'Support';
  }
  return ROLE_NAMES[base] || 'Member';
}

function safeLocalStorage(win = typeof window !== 'undefined' ? window : null) {
  try {
    return win?.localStorage ?? null;
  } catch {
    return null;
  }
}

function pinStorageKey(session) {
  const identity = session?.user?.sub || session?.user?.email || 'default';
  return `${PINS_PREFIX}${identity}`;
}

export function readPinnedActionIds(session, storage = safeLocalStorage()) {
  try {
    const raw = storage?.getItem(pinStorageKey(session));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed.filter((id) => typeof id === 'string' && id.trim()))];
  } catch {
    return [];
  }
}

export function writePinnedActionIds(session, ids, storage = safeLocalStorage()) {
  const clean = [...new Set((Array.isArray(ids) ? ids : []).filter((id) => typeof id === 'string' && id.trim()))];
  try {
    if (clean.length) storage?.setItem(pinStorageKey(session), JSON.stringify(clean));
    else storage?.removeItem(pinStorageKey(session));
  } catch {
    // Private browsing or quota limits should not break pin interaction.
  }
  return clean;
}

/** Classify a fetch or API error honestly so UI never shows a reassuring zero. */
export function classifyLoadError(err, nav = typeof navigator !== 'undefined' ? navigator : null) {
  if (nav && nav.onLine === false) {
    return {
      status: 'offline',
      message: 'You appear to be offline. Reconnect to load current records.',
    };
  }
  if (err && (err.status === 403 || err.code === 'FORBIDDEN')) {
    return {
      status: 'denied',
      message: 'The server declined access to this scope.',
    };
  }
  if (err && (err.status === 401 || err.code === 'UNAUTHORIZED')) {
    return {
      status: 'unauthorized',
      message: 'Sign in again to load current records.',
    };
  }
  if (err && typeof err.status === 'number' && err.status >= 400) {
    return {
      status: 'unavailable',
      message: 'This service is currently unavailable. Try again in a moment.',
    };
  }
  if (err && (err.name === 'TypeError' || /network|failed to fetch|offline/i.test(String(err.message || '')))) {
    return {
      status: 'offline',
      message: 'Could not reach the server. Check your connection and try again.',
    };
  }
  return {
    status: 'unavailable',
    message: 'Could not load current records. Try again in a moment.',
  };
}

/**
 * Disambiguate partner targets by display name, programme, and organisation,
 * flagging duplicate names and multi-programme memberships clearly.
 */
export function buildPartnerCandidates(programmes, peopleByProgramme, instanceName) {
  const rawItems = [];
  const companyNameCounts = new Map();
  const personProgrammes = new Map();

  for (const p of programmes) {
    const details = peopleByProgramme.get(p.id);
    if (!details) continue;
    for (const c of details.companies ?? []) {
      const key = String(c.name || c.id || '').trim().toLowerCase();
      if (key) companyNameCounts.set(key, (companyNameCounts.get(key) ?? 0) + 1);
    }
    for (const person of details.people ?? []) {
      const emailKey = String(person.email || person.id || '').trim().toLowerCase();
      if (!emailKey) continue;
      if (!personProgrammes.has(emailKey)) personProgrammes.set(emailKey, new Set());
      personProgrammes.get(emailKey).add(p.name);
    }
  }

  for (const p of programmes) {
    const hasDetails = peopleByProgramme.has(p.id);
    const details = hasDetails ? peopleByProgramme.get(p.id) : null;
    const peopleCount = hasDetails && Array.isArray(details?.people)
      ? details.people.length
      : null;
    const detailLine = !hasDetails
      ? 'Partner details unavailable'
      : (peopleCount === null
          ? 'Partner programme'
          : `${peopleCount} ${peopleCount === 1 ? 'person' : 'people'}`);

    rawItems.push({
      id: `programme:${p.id}`,
      kind: 'Programme',
      scope: { programmeId: p.id },
      label: p.name,
      programme: p.name,
      organisation: instanceName,
      detail: detailLine,
      href: `#/programmes?id=${encodeURIComponent(p.id)}`,
      copyRef: `programme:${p.id} (${p.name})`,
      nextOwner: 'Programme administrator',
      disambiguation: hasDetails ? '' : 'Member and company details for this programme were not loaded.',
      searchText: `${p.name} ${p.id} ${p.description || ''} ${instanceName} programme`,
    });

    if (!details) continue;

    for (const c of details.companies ?? []) {
      const nameKey = String(c.name || c.id || '').trim().toLowerCase();
      const duplicateName = (companyNameCounts.get(nameKey) ?? 0) > 1;
      rawItems.push({
        id: `company:${p.id}:${c.id}`,
        kind: 'Company',
        ...(c.id ? { scope: { programmeId: p.id, companyId: c.id } } : {}),
        label: c.name || c.id,
        programme: p.name,
        organisation: c.name || c.id,
        instanceLabel: instanceName,
        detail: duplicateName ? 'Shared company name across programmes' : 'Partner organisation',
        href: `#/programmes?id=${encodeURIComponent(p.id)}&company=${encodeURIComponent(c.id)}`,
        copyRef: `company:${p.id}/${c.id} (${c.name || c.id} in ${p.name})`,
        nextOwner: 'Programme administrator',
        disambiguation: duplicateName ? `Multiple companies share this name; confirm programme "${p.name}".` : '',
        searchText: `${c.name || ''} ${c.id} ${p.name} ${instanceName} company partner`,
      });
    }

    for (const person of details.people ?? []) {
      const emailKey = String(person.email || person.id || '').trim().toLowerCase();
      const allProgrammes = [...(personProgrammes.get(emailKey) ?? [])];
      const otherProgrammes = allProgrammes.filter((name) => name !== p.name);
      const companyName = person.company?.name || '';
      const companyHref = person.company?.id
        ? `#/programmes?id=${encodeURIComponent(p.id)}&company=${encodeURIComponent(person.company.id)}`
        : `#/programmes?id=${encodeURIComponent(p.id)}`;
      rawItems.push({
        id: `person:${p.id}:${person.id || person.email}`,
        kind: 'Person',
        ...(person.id ? { scope: { programmeId: p.id, userId: person.id } } : {}),
        label: person.name || person.email,
        subLabel: person.email && person.name && person.name !== person.email ? person.email : '',
        programme: p.name,
        organisation: companyName || instanceName,
        detail: person.disabled ? 'Account disabled' : (person.joinedThrough ? `Joined via ${person.joinedThrough}` : 'Partner member'),
        href: companyHref,
        copyRef: `partner:${person.email || person.id} (${p.name}${companyName ? ` / ${companyName}` : ''})`,
        nextOwner: 'Programme administrator',
        disambiguation: otherProgrammes.length
          ? `Also belongs to ${otherProgrammes.join(', ')}. Inspect scope before changing access.`
          : '',
        searchText: `${person.name || ''} ${person.email || ''} ${p.name} ${companyName} ${instanceName} person partner`,
      });
    }
  }

  return rawItems;
}

const customSourceLoaders = new Map();

/**
 * Extension point for Plans 85 to 90: register a custom first-question source
 * loader by name without modifying console/app.js or home-tasks.js.
 */
export function registerTaskSourceLoader(name, loader) {
  if (!name || typeof loader !== 'function') {
    throw new Error('registerTaskSourceLoader requires a source name and loader function');
  }
  customSourceLoaders.set(String(name), loader);
}

export function unregisterTaskSourceLoader(name) {
  return customSourceLoaders.delete(String(name));
}

async function loadSourceCandidates(sourceName, deps) {
  if (customSourceLoaders.has(sourceName)) {
    return await customSourceLoaders.get(sourceName)(deps);
  }
  const { api, ctx, instanceName, navigator: nav } = deps;

  if (sourceName === 'partners') {
    if (!ctx.canView('programmes') || !ctx.canAction('programme.manage')) {
      return { status: 'denied', items: [], message: 'You do not have permission to view partner programmes.' };
    }
    try {
      const resp = await api('/api/v1/programmes');
      const programmes = Array.isArray(resp?.programmes) ? resp.programmes : [];
      if (!programmes.length) return { status: 'empty', items: [] };
      const peopleByProgramme = new Map();
      const DETAIL_CAP = 50;
      const BATCH_SIZE = 6;
      const toFetch = programmes.slice(0, DETAIL_CAP);
      let failedDetails = 0;
      for (let i = 0; i < toFetch.length; i += BATCH_SIZE) {
        const batch = toFetch.slice(i, i + BATCH_SIZE);
        await Promise.all(batch.map(async (p) => {
          try {
            const detail = await api(`/api/v1/programmes/${encodeURIComponent(p.id)}/people`);
            if (detail && (Array.isArray(detail.people) || Array.isArray(detail.companies))) {
              peopleByProgramme.set(p.id, detail);
            } else {
              failedDetails++;
            }
          } catch {
            failedDetails++;
          }
        }));
      }
      const warnings = [];
      if (failedDetails > 0) {
        warnings.push(`Partner details for ${failedDetails} ${failedDetails === 1 ? 'programme' : 'programmes'} could not be loaded. Open Partner programmes if a person or company is missing.`);
      }
      if (programmes.length > DETAIL_CAP) {
        warnings.push(`Showing member and company details for the first ${DETAIL_CAP} of ${programmes.length} programmes. Open Partner programmes to browse all.`);
      }
      const items = buildPartnerCandidates(programmes, peopleByProgramme, instanceName);
      return { status: items.length ? 'ready' : 'empty', items, warning: warnings.join(' ') };
    } catch (err) {
      return { ...classifyLoadError(err, nav), items: [] };
    }
  }

  if (sourceName === 'teams') {
    if (!ctx.canAction('audit.export') || (!ctx.canView('audit') && !ctx.canView('activity'))) {
      return { status: 'denied', items: [], message: 'You do not have permission to audit team activity.' };
    }
    const items = [];
    let anySucceeded = false;
    let lastErr = null;
    const failedSources = [];

    if (ctx.canAction('grant.edit')) {
      try {
        const resp = await api('/api/v1/groups');
        if (!Array.isArray(resp?.groups)) throw new Error('Groups list unavailable');
        anySucceeded = true;
        for (const g of resp.groups) {
          const isProgramme = typeof g.name === 'string' && g.name.startsWith('programme-');
          const href = ctx.canView('audit')
            ? `#/audit?team=${encodeURIComponent(`group:${g.name}`)}`
            : `#/activity?q=${encodeURIComponent(g.name)}`;
          items.push({
            id: `group:${g.name}`,
            kind: isProgramme ? 'Partner group' : 'Group',
            label: g.name,
            programme: isProgramme ? (g.description || g.name) : '',
            organisation: instanceName,
            detail: typeof g.memberCount === 'number'
              ? `${g.memberCount} ${g.memberCount === 1 ? 'member' : 'members'}`
              : (g.source ? `${g.source} group` : 'Group'),
            href,
            copyRef: `group:${g.name}`,
            nextOwner: 'Audit reviewer',
            searchText: `${g.name} ${g.description || ''} ${g.source || ''} ${instanceName} group team`,
          });
        }
      } catch (err) {
        lastErr = err;
        failedSources.push('groups');
      }
    }

    if (ctx.canView('projects')) {
      try {
        const resp = await api('/api/v1/projects');
        if (!Array.isArray(resp?.projects)) throw new Error('Projects list unavailable');
        anySucceeded = true;
        for (const p of resp.projects) {
          const href = ctx.canView('audit')
            ? `#/audit?team=${encodeURIComponent(`project:${p.id}`)}`
            : `#/activity?q=${encodeURIComponent(p.name)}`;
          items.push({
            id: `project:${p.id}`,
            kind: 'Project',
            label: p.name,
            organisation: instanceName,
            detail: p.myRole ? `Your role: ${p.myRole}` : 'Team project',
            href,
            copyRef: `project:${p.id} (${p.name})`,
            nextOwner: 'Audit reviewer',
            searchText: `${p.name} ${p.id} ${instanceName} project team`,
          });
        }
      } catch (err) {
        lastErr = err;
        failedSources.push('projects');
      }
    }

    if ((!anySucceeded || !items.length) && lastErr) {
      return { ...classifyLoadError(lastErr, nav), items: [] };
    }
    const warning = failedSources.length
      ? `Some team sources (${failedSources.join(', ')}) are unavailable. Showing available matches.`
      : '';
    return { status: items.length ? 'ready' : 'empty', items, warning };
  }

  if (sourceName === 'access-help') {
    const canUsers = ctx.canView('users');
    const canMessages = ctx.canView('messages');
    const canPreview = ctx.canView('preview');
    if (!canUsers && !canMessages && !canPreview) {
      return { status: 'denied', items: [], message: 'You do not have permission to inspect access help.' };
    }
    const items = [];
    let anySucceeded = false;
    let lastErr = null;
    const failedSources = [];

    if (canUsers) {
      try {
        const reqResp = await api('/api/v1/access-requests?status=open');
        if (!Array.isArray(reqResp?.requests)) throw new Error('Access requests unavailable');
        anySucceeded = true;
        for (const req of reqResp.requests) {
          const name = req.name || req.email || req.id;
          items.push({
            id: `request:${req.id}`,
            kind: 'Open request',
            label: name,
            subLabel: req.email && req.email !== name ? req.email : '',
            organisation: req.organisation || instanceName,
            detail: req.reason || 'Waiting for an access decision',
            href: `#/users?tab=requests&request=${encodeURIComponent(req.id)}`,
            copyRef: `access-request:${req.id}`,
            nextOwner: 'Workspace administrator',
            searchText: `${name} ${req.email || ''} ${req.reason || ''} request access`,
          });
        }
      } catch (err) {
        lastErr = err;
        failedSources.push('access requests');
      }

      try {
        const userResp = await api('/api/v1/users?pageSize=50');
        if (!Array.isArray(userResp?.users)) throw new Error('People directory unavailable');
        anySucceeded = true;
        for (const u of userResp.users) {
          const name = u.name || u.email || u.id;
          items.push({
            id: `user:${u.id}`,
            kind: 'Account',
            label: name,
            subLabel: u.email && u.email !== name ? u.email : '',
            organisation: instanceName,
            detail: u.disabledAt ? 'Disabled account' : `Role: ${u.role || 'member'}`,
            href: `#/users?focus=${encodeURIComponent(u.id)}`,
            copyRef: `user:${u.id} (${u.email || name})`,
            nextOwner: 'Workspace administrator',
            searchText: `${name} ${u.email || ''} ${u.role || ''} ${(u.groups || []).join(' ')} account user`,
          });
        }
      } catch (err) {
        lastErr = err;
        failedSources.push('people directory');
      }
    }

    if (canMessages && !canUsers) {
      try {
        const msgResp = await api('/api/v1/messages');
        if (!Array.isArray(msgResp?.messages)) throw new Error('Support notices unavailable');
        anySucceeded = true;
        for (const m of msgResp.messages.slice(0, 20)) {
          items.push({
            id: `message:${m.id}`,
            kind: 'Support notice',
            label: m.title || m.subject || 'Notice',
            organisation: instanceName,
            detail: m.severity ? `Severity: ${m.severity}` : 'Workspace message',
            href: `#/messages?focus=${encodeURIComponent(m.id)}`,
            copyRef: `message:${m.id}`,
            nextOwner: 'Support team',
            searchText: `${m.title || ''} ${m.body || ''} message notice support`,
          });
        }
      } catch (err) {
        lastErr = err;
        failedSources.push('support notices');
      }
    }

    if (canPreview && ctx.canAction('grant.edit') && !canUsers) {
      try {
        const groupResp = await api('/api/v1/groups');
        if (!Array.isArray(groupResp?.groups)) throw new Error('Groups unavailable');
        anySucceeded = true;
        for (const g of groupResp.groups) {
          items.push({
            id: `preview:${g.name}`,
            kind: 'Access preview',
            label: g.name,
            organisation: instanceName,
            detail: 'Inspect what this group can access (read-only)',
            href: `#/preview?groups=${encodeURIComponent(g.name)}`,
            copyRef: `preview:${g.name}`,
            nextOwner: 'Support team',
            searchText: `${g.name} ${g.description || ''} preview group access`,
          });
        }
      } catch (err) {
        lastErr = err;
        failedSources.push('groups');
      }
    }

    if ((!anySucceeded || !items.length) && lastErr) {
      return { ...classifyLoadError(lastErr, nav), items: [] };
    }
    const warning = failedSources.length
      ? `Some access sources (${failedSources.join(', ')}) are unavailable. Showing available matches.`
      : '';
    return { status: items.length ? 'ready' : 'empty', items, warning };
  }

  if (sourceName === 'reviews') {
    if (!ctx.canView('approvals') || !ctx.canAction('approval.act')) {
      return { status: 'denied', items: [], message: 'You do not have permission to review approvals.' };
    }
    try {
      const resp = await api('/api/v1/approvals');
      const inbox = (resp?.approvals ?? []).filter((a) =>
        a.relation === 'inbox'
        && a.approvable !== false
        && a.state !== 'waiting_for_proof'
        && a.state !== 'changes_requested');
      const items = inbox.map((a) => ({
        id: `approval:${a.id}`,
        kind: 'Pending review',
        label: a.title || a.subject || a.toolId || `Approval ${a.id}`,
        programme: a.projectName || '',
        organisation: instanceName,
        detail: a.createdByName ? `Requested by ${a.createdByName}` : `Status: ${a.state || 'waiting'}`,
        href: `#/approvals?focus=${encodeURIComponent(a.id)}`,
        copyRef: `approval:${a.id}`,
        nextOwner: 'Assigned reviewer',
        searchText: `${a.title || ''} ${a.subject || ''} ${a.createdByName || ''} ${a.projectName || ''} ${a.toolId || ''}`,
      }));
      return { status: items.length ? 'ready' : 'empty', items };
    } catch (err) {
      return { ...classifyLoadError(err, nav), items: [] };
    }
  }

  if (sourceName === 'projects') {
    if (!ctx.canView('projects')) {
      return { status: 'denied', items: [], message: 'You do not have permission to view projects.' };
    }
    try {
      const resp = await api('/api/v1/projects');
      const projects = Array.isArray(resp?.projects) ? resp.projects : [];
      const items = projects.map((p) => ({
        id: `project:${p.id}`,
        kind: 'Project',
        label: p.name,
        organisation: instanceName,
        detail: p.myRole ? `Role: ${p.myRole}` : 'Project workspace',
        href: `#/projects?project=${encodeURIComponent(p.id)}`,
        copyRef: `project:${p.id} (${p.name})`,
        nextOwner: 'Project member',
        searchText: `${p.name} ${p.id} ${p.myRole || ''} project`,
      }));
      return { status: items.length ? 'ready' : 'empty', items };
    } catch (err) {
      return { ...classifyLoadError(err, nav), items: [] };
    }
  }

  return { status: 'empty', items: [] };
}

function makeSkeletonList(el, count, rowClass = 'home-sk-row', label = 'Loading…') {
  return el('div', { class: 'home-skeleton', role: 'status', 'aria-busy': 'true' },
    el('p', { class: 'sub flush home-skeleton-label' }, label),
    el('div', { class: 'home-skeleton-grid', 'aria-hidden': 'true' },
      ...Array.from({ length: count }, () => el('div', { class: rowClass }))));
}

function renderEmptySuggestions(el, suggestions, ctx, navIcon, label = 'Other permitted tasks') {
  if (!suggestions.length) return null;
  return el('div', { class: 'home-empty-suggestions' },
    el('p', { class: 'muted flush home-empty-suggestions-label' }, label),
    el('div', { class: 'home-suggestion-row' },
      ...suggestions.map((action) =>
        el('a', {
          class: 'btn',
          href: resolveActionHref(action, ctx),
          'data-action-id': action.id,
        },
        typeof navIcon === 'function' ? navIcon(action.icon || 'home') : null,
        action.title))));
}

function renderStateNotice(el, { tone = 'unavailable', title, message, onRetry, fallbackHref, fallbackLabel, suggestions, ctx, navIcon }) {
  return el('div', {
    class: `card home-state-card home-state--${tone}`,
    role: tone === 'denied' || tone === 'offline' || tone === 'unavailable' ? 'alert' : 'status',
    'data-home-state': tone,
  },
  title ? el('h2', { class: 'flush home-state-title' }, title) : null,
  el('p', { class: 'sub flush' }, message),
  (onRetry || fallbackHref)
    ? el('div', { class: 'home-state-actions' },
        onRetry ? el('button', { type: 'button', class: 'btn primary', onclick: onRetry }, 'Try again') : null,
        fallbackHref ? el('a', { class: 'btn', href: fallbackHref }, fallbackLabel || 'Back to Home') : null)
    : null,
  suggestions?.length ? renderEmptySuggestions(el, suggestions, ctx, navIcon) : null);
}

/**
 * Render the focused first-question flow (#/home?task=<id>).
 */
async function renderTaskQuestionView(main, taskId, deps) {
  const {
    el,
    ctx,
    registry,
    instanceName,
    roleName,
    navIcon,
    navigate,
    announce,
    toast,
    win,
  } = deps;
  const task = registry.getPermitted(taskId, ctx);
  const incident = taskId === 'block-partner' && incidentReturn(deps.params);
  const returnHref = incident || task?.returnPath || '#/home';

  const returnToHome = () => {
    try { win.sessionStorage?.setItem('lw-home-return-task', taskId); } catch { /* ignore */ }
    navigate(returnHref);
  };

  if (!task || !task.firstQuestion) {
    const suggestions = registry.emptyStateSuggestions(ctx, { limit: 4 });
    main.replaceChildren(
      el('header', { class: 'home-header' },
        el('div', { class: 'home-meta' },
          el('span', { class: 'home-instance' }, instanceName),
          el('span', { class: 'chip home-role-chip' }, roleName)),
        el('h1', { class: 'flush' }, 'Task unavailable')),
      renderStateNotice(el, {
        tone: 'denied',
        message: 'This task is not available for your current role or permissions.',
        fallbackHref: '#/home',
        fallbackLabel: 'Back to Home',
        suggestions,
        ctx,
        navIcon,
      }),
    );
    return;
  }

  const q = task.firstQuestion;
  const directHref = q.directHref || resolveActionDestination(task, ctx);
  const isMultiStep = Boolean(q.multiStep && Array.isArray(q.steps) && q.steps.length > 1);

  let step = 1;
  let filterText = '';
  let loadState = { status: 'loading', items: [], message: '', warning: '' };
  let selectedItem = null;

  const bodyHost = el('div', { class: 'home-task-body' });
  const progressHost = isMultiStep
    ? el('div', { class: 'home-progress', role: 'status', 'aria-live': 'polite' })
    : null;

  function renderProgress() {
    if (!progressHost || !isMultiStep) return;
    const stepLabel = q.steps[step - 1] || '';
    progressHost.replaceChildren(
      el('span', { class: 'home-progress-step' }, `Step ${step} of ${q.steps.length}`),
      stepLabel ? el('span', { class: 'muted' }, stepLabel) : null,
    );
  }

  const header = el('header', { class: 'home-header home-task-header' },
    el('div', { class: 'home-task-nav' },
      el('button', {
        type: 'button',
        class: 'btn home-back-btn',
        onclick: () => {
          if (step > 1) {
            step = 1;
            selectedItem = null;
            renderStep();
            announce(`Returned to ${q.prompt}`);
          } else {
            returnToHome();
          }
        },
      }, '← Back'),
      el('button', {
        type: 'button',
        class: 'btn home-cancel-btn',
        onclick: returnToHome,
      }, 'Cancel')),
    el('div', { class: 'home-meta' },
      el('span', { class: 'home-instance' }, instanceName),
      el('span', { class: 'chip home-role-chip' }, roleName),
      el('span', { class: 'muted' }, task.title)),
    incident ? el('a', { href: incident }, 'Return to incident') : null,
    progressHost,
    el('h1', { class: 'flush home-question-title' }, q.prompt),
    q.hint ? el('p', { class: 'sub flush' }, q.hint) : null,
  );

  main.replaceChildren(header, bodyHost);
  const reviewHost = taskId === 'block-partner' && deps.partnerReview ? el('div', {}) : null;
  if (reviewHost) {
    main.append(reviewHost);
    deps.partnerReview(reviewHost, null);
  }

  function renderStep2() {
    renderProgress();
    const item = selectedItem;
    if (!item) {
      step = 1;
      renderStep1();
      return;
    }

    const copyBtn = item.copyRef
      ? el('button', { type: 'button', class: 'btn home-copy-btn' }, 'Copy reference')
      : null;
    if (copyBtn && item.copyRef) {
      wireCopyFeedback(copyBtn, () => item.copyRef, {
        idleLabel: 'Copy reference',
        copiedLabel: 'Copied \u2713',
        message: 'Reference copied',
        toast,
      });
    }

    const metaRows = [
      ['Match', item.label],
      ...(item.subLabel ? [['Account', item.subLabel]] : []),
      ...(item.programme ? [['Programme', item.programme]] : []),
      ...(item.organisation ? [['Organisation', item.organisation]] : []),
      ...(item.kind ? [['Type', item.kind]] : []),
      ...(q.nextOwner || item.nextOwner ? [['Next owner', item.nextOwner || q.nextOwner]] : []),
    ];

    const backToPickerBtn = el('button', {
      type: 'button',
      class: 'btn',
      onclick: () => {
        step = 1;
        renderStep1({ focusItemId: item.id });
        announce(`Returned to ${q.prompt}`);
      },
    }, '← Back to matches');

    const openBtn = el('a', {
      class: 'btn primary',
      href: incident ? item.href + '&returnTo=' + encodeURIComponent(incident) : item.href,
      'data-state': 'idle',
      onclick: (ev) => {
        ev.currentTarget.setAttribute('data-state', 'committed');
      },
    }, q.confirmLabel || 'Continue');

    const cancelLink = el('button', {
      type: 'button',
      class: 'btn',
      onclick: returnToHome,
    }, incident ? 'Return to incident' : 'Return to Home');

    bodyHost.replaceChildren(
      el('section', { class: 'card stack home-handoff-card', 'aria-label': 'Selected target summary', 'data-state': 'committed' },
        el('div', { class: 'home-handoff-head' },
          el('h2', { class: 'flush' }, item.label),
          item.kind ? el('span', { class: 'chip' }, item.kind) : null),
        item.disambiguation
          ? el('p', { class: 'policy-warning flush', role: 'note' }, item.disambiguation)
          : null,
        el('dl', { class: 'home-facts' },
          ...metaRows.flatMap(([k, v]) => [el('dt', {}, k), el('dd', {}, v)])),
        q.outcomeNote
          ? el('p', { class: 'sub flush home-outcome-note' }, q.outcomeNote)
          : null,
        el('div', { class: 'home-handoff-actions' },
          openBtn,
          copyBtn,
          backToPickerBtn,
          cancelLink),
      ),
    );
    if (taskId === 'block-partner' && deps.partnerReview) {
      reviewHost?.remove();
      if (item.scope) deps.partnerReview(bodyHost, item.scope);
      else bodyHost.append(el('p', { role: 'alert' }, 'The exact partner ID is missing. Access review is unavailable.'));
    }
    openBtn.focus();
  }

  function renderStep1(opts = {}) {
    if (reviewHost && !reviewHost.parentNode) main.append(reviewHost);
    renderProgress();
    if (loadState.status === 'loading') {
      bodyHost.replaceChildren(
        makeSkeletonList(el, 4, 'home-sk-candidate', `Loading options for ${task.title}…`),
      );
      return;
    }

    if (loadState.status === 'offline' || loadState.status === 'unavailable' || loadState.status === 'denied' || loadState.status === 'unauthorized') {
      const suggestions = registry.emptyStateSuggestions(ctx, { excludeIds: [task.id], limit: 3 });
      bodyHost.replaceChildren(
        renderStateNotice(el, {
          tone: loadState.status,
          message: loadState.message,
          onRetry: loadState.status === 'denied' ? null : () => void fetchCandidates(),
          fallbackHref: loadState.status === 'denied' ? '#/home' : directHref,
          fallbackLabel: loadState.status === 'denied' ? 'Back to Home' : (q.directLabel || 'Open workspace'),
          suggestions,
          ctx,
          navIcon,
        }),
      );
      return;
    }

    if (loadState.status === 'empty' || loadState.items.length === 0) {
      const suggestions = registry.emptyStateSuggestions(ctx, { excludeIds: [task.id], limit: 4 });
      bodyHost.replaceChildren(
        renderStateNotice(el, {
          tone: 'empty',
          message: q.emptyInstanceText || 'Nothing is set up here yet.',
          fallbackHref: directHref,
          fallbackLabel: q.directLabel || 'Open section',
          suggestions,
          ctx,
          navIcon,
        }),
      );
      return;
    }

    const query = filterText.trim().toLowerCase();
    const matches = query
      ? loadState.items.filter((item) => {
          const hay = `${item.label || ''} ${item.subLabel || ''} ${item.programme || ''} ${item.organisation || ''} ${item.kind || ''} ${item.searchText || ''}`.toLowerCase();
          return query.split(/\s+/).every((part) => hay.includes(part));
        })
      : loadState.items;

    const filterInput = el('input', {
      type: 'search',
      class: 'home-filter-input',
      value: filterText,
      placeholder: q.placeholder || 'Filter options…',
      'aria-label': q.placeholder || 'Filter options',
      autocomplete: 'off',
    });

    const listHost = el('div', { class: 'home-candidate-list', role: 'list' });

    function paintMatches(focusId = '') {
      const qStr = filterText.trim().toLowerCase();
      const filtered = qStr
        ? loadState.items.filter((item) => {
            const hay = `${item.label || ''} ${item.subLabel || ''} ${item.programme || ''} ${item.organisation || ''} ${item.kind || ''} ${item.searchText || ''}`.toLowerCase();
            return qStr.split(/\s+/).every((part) => hay.includes(part));
          })
        : loadState.items;

      if (!filtered.length) {
        const clearBtn = el('button', {
          type: 'button',
          class: 'btn',
          onclick: () => {
            filterText = '';
            filterInput.value = '';
            paintMatches();
            filterInput.focus();
          },
        }, 'Clear filter');
        listHost.replaceChildren(
          el('div', { class: 'card home-state-card home-state--no-matches', role: 'status', 'data-home-state': 'no-matches' },
            el('p', { class: 'sub flush' }, `No matches for "${filterText.trim()}" within your permitted scope.`),
            el('div', { class: 'home-state-actions' }, clearBtn)),
        );
        return;
      }

      const nodes = filtered.map((item) => {
        const metaChips = [
          item.kind ? el('span', { class: 'chip' }, item.kind) : null,
          item.programme ? el('span', { class: 'chip home-chip-programme' }, `Programme: ${item.programme}`) : null,
          item.organisation ? el('span', { class: 'chip home-chip-org' }, `Organisation: ${item.organisation}`) : null,
        ].filter(Boolean);

        const copyBtn = item.copyRef
          ? el('button', { type: 'button', class: 'btn btn-sm home-copy-btn' }, 'Copy ref')
          : null;
        if (copyBtn && item.copyRef) {
          wireCopyFeedback(copyBtn, () => item.copyRef, {
            idleLabel: 'Copy ref',
            copiedLabel: 'Copied \u2713',
            message: 'Reference copied',
            toast,
          });
        }

        const primaryControl = isMultiStep
          ? el('button', {
              type: 'button',
              class: 'home-candidate-btn',
              'data-candidate-id': item.id,
              'data-state': 'idle',
              onclick: () => {
                selectedItem = item;
                step = 2;
                renderStep2();
                announce(`Selected ${item.label}`);
              },
            },
            el('span', { class: 'home-candidate-title' }, item.label),
            item.subLabel ? el('span', { class: 'muted home-candidate-sub' }, item.subLabel) : null,
            item.detail ? el('span', { class: 'muted home-candidate-detail' }, item.detail) : null,
            metaChips.length ? el('span', { class: 'chips home-candidate-chips' }, ...metaChips) : null,
            item.disambiguation ? el('span', { class: 'home-disambig-note' }, item.disambiguation) : null)
          : el('a', {
              class: 'home-candidate-btn',
              href: item.href,
              'data-candidate-id': item.id,
              'data-state': 'idle',
            },
            el('span', { class: 'home-candidate-title' }, item.label),
            item.subLabel ? el('span', { class: 'muted home-candidate-sub' }, item.subLabel) : null,
            item.detail ? el('span', { class: 'muted home-candidate-detail' }, item.detail) : null,
            metaChips.length ? el('span', { class: 'chips home-candidate-chips' }, ...metaChips) : null,
            item.disambiguation ? el('span', { class: 'home-disambig-note' }, item.disambiguation) : null);

        return el('div', { class: 'card home-candidate', role: 'listitem' },
          primaryControl,
          copyBtn ? el('div', { class: 'home-candidate-aside' }, copyBtn) : null);
      });

      listHost.replaceChildren(...nodes);
      if (focusId) {
        const target = [...listHost.querySelectorAll('[data-candidate-id]')].find(
          (node) => node.getAttribute('data-candidate-id') === focusId,
        );
        target?.focus?.();
      }
    }

    filterInput.addEventListener('input', () => {
      filterText = filterInput.value;
      paintMatches();
    });

    const toolbar = el('div', { class: 'home-picker-bar' },
      filterInput,
      el('a', { class: 'btn', href: directHref }, q.directLabel || 'Open section'));

    const warningNode = loadState.warning
      ? el('p', { class: 'policy-warning flush', role: 'status' }, loadState.warning)
      : null;

    bodyHost.replaceChildren(
      ...(warningNode ? [warningNode] : []),
      toolbar,
      listHost,
    );
    paintMatches(opts.focusItemId || '');
    if (!opts.focusItemId) filterInput.focus();
  }

  function renderStep() {
    if (step === 2 && isMultiStep && selectedItem) renderStep2();
    else renderStep1();
  }

  async function fetchCandidates() {
    loadState = { status: 'loading', items: [], message: '', warning: '' };
    renderStep1();
    const res = await loadSourceCandidates(q.source, deps);
    if (!main.isConnected) return;
    loadState = {
      status: res.status || 'empty',
      items: Array.isArray(res.items) ? res.items : [],
      message: res.message || '',
      warning: res.warning || '',
    };
    if (incident && loadState.status === 'ready') {
      const target = deps.params.get('target');
      const candidates = loadState.items.filter(item => item.id === target ||
        (target?.startsWith('user:') && item.id.startsWith('person:') && item.id.split(':')[2] === target.slice(5)) ||
        (target?.startsWith('company:') && item.id.startsWith('company:') && item.id.split(':')[2] === target.slice(8)));
      if (candidates.length === 1) {
        selectedItem = candidates[0];
        step = 2;
      } else {
        if (candidates.length) loadState.items = candidates;
        loadState.warning += ' Confirm the partner and programme. The incident target could not be uniquely matched.';
      }
    }
    renderStep();
  }

  await fetchCandidates();
}

/**
 * Render the member section: assigned work (approvals) and recent pieces/projects.
 */
function createMemberWorkSection(deps) {
  const { el, api, ctx, registry, navIcon, lollyHref, when, navigator: nav } = deps;
  if (!ctx.canView('projects') && !ctx.canView('approvals')) return null;

  const section = el('section', { class: 'home-section home-member-work', 'aria-labelledby': 'home-work-heading' });
  const heading = el('h2', { id: 'home-work-heading', class: 'home-section-heading' }, 'Assigned work and recent pieces');
  const host = el('div', { class: 'home-work-grid' });
  section.append(heading, host);

  async function load() {
    host.replaceChildren(
      el('div', { class: 'card home-work-card' },
        makeSkeletonList(el, 3, 'home-sk-row', 'Loading assigned work…')),
      el('div', { class: 'card home-work-card' },
        makeSkeletonList(el, 3, 'home-sk-row', 'Loading recent pieces…')),
    );

    const [apprResult, projResult] = await Promise.all([
      ctx.canView('approvals')
        ? api('/api/v1/approvals').then((d) => ({ ok: true, data: d }), (err) => ({ ok: false, err }))
        : Promise.resolve({ ok: true, skipped: true, data: null }),
      ctx.canView('projects')
        ? api('/api/v1/projects').then((d) => ({ ok: true, data: d }), (err) => ({ ok: false, err }))
        : Promise.resolve({ ok: true, skipped: true, data: null }),
    ]);

    if (!section.isConnected) return;
    const cards = [];

    if (!apprResult.skipped) {
      if (!apprResult.ok) {
        const info = classifyLoadError(apprResult.err, nav);
        cards.push(renderStateNotice(el, {
          tone: info.status,
          title: 'Assigned work',
          message: info.message,
          onRetry: () => void load(),
        }));
      } else {
        const approvals = Array.isArray(apprResult.data?.approvals) ? apprResult.data.approvals : [];
        const inbox = approvals.filter((a) => a.relation === 'inbox');
        const openMine = approvals.filter((a) => a.relation === 'mine' && (a.state === 'submitted' || a.state === 'in_review'));
        const rows = [...inbox, ...openMine].slice(0, 5);

        cards.push(el('div', { class: 'card stack home-work-card' },
          el('div', { class: 'home-card-head' },
            el('h3', { class: 'flush' }, 'Assigned work'),
            el('a', { class: 'btn btn-sm', href: '#/approvals' }, 'Open approvals')),
          rows.length
            ? el('ul', { class: 'home-item-list' },
                ...rows.map((a) => el('li', { class: 'home-item-row' },
                  el('a', { class: 'home-item-link', href: `#/approvals?focus=${encodeURIComponent(a.id)}` },
                    el('span', { class: 'home-item-title' }, a.title || a.subject || a.toolId || 'Approval request'),
                    el('span', { class: 'muted home-item-meta' },
                      a.relation === 'inbox' ? 'Waiting on your review' : `Your request · ${a.state || 'open'}`)))))
            : el('p', { class: 'empty flush' }, 'No assigned approvals waiting right now.')));
      }
    }

    if (!projResult.skipped) {
      if (!projResult.ok) {
        const info = classifyLoadError(projResult.err, nav);
        cards.push(renderStateNotice(el, {
          tone: info.status,
          title: 'Recent pieces and projects',
          message: info.message,
          onRetry: () => void load(),
        }));
      } else {
        const projects = Array.isArray(projResult.data?.projects) ? projResult.data.projects : [];
        const sorted = [...projects]
          .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
          .slice(0, 5);
        const suggestions = sorted.length
          ? []
          : registry.emptyStateSuggestions(ctx, { excludeIds: ['open-project'], limit: 3 });

        cards.push(el('div', { class: 'card stack home-work-card' },
          el('div', { class: 'home-card-head' },
            el('h3', { class: 'flush' }, 'Recent pieces and projects'),
            el('a', { class: 'btn btn-sm', href: '#/projects' }, 'All projects')),
          sorted.length
            ? el('ul', { class: 'home-item-list' },
                ...sorted.map((p) => el('li', { class: 'home-item-row' },
                  el('a', { class: 'home-item-link', href: `#/projects?project=${encodeURIComponent(p.id)}` },
                    el('span', { class: 'home-item-title' }, p.name),
                    el('span', { class: 'muted home-item-meta' },
                      [
                        p.myRole ? `Role: ${p.myRole}` : null,
                        p.updatedAt && typeof when === 'function' ? `Updated ${when(p.updatedAt)}` : null,
                      ].filter(Boolean).join(' · '))),
                  typeof lollyHref === 'function'
                    ? el('a', { class: 'btn btn-sm', href: lollyHref(`/#/p?team=${encodeURIComponent(p.id)}`) }, 'Open in Lolly')
                    : null)))
            : el('div', { class: 'stack' },
                el('p', { class: 'empty flush' }, 'No projects or recent pieces yet.'),
                suggestions.length ? renderEmptySuggestions(el, suggestions, ctx, navIcon, 'Where to start') : null)));
      }
    }

    host.replaceChildren(...cards);
  }

  void load();
  return section;
}

/**
 * Operator service health disclosure (collapsed by default, loads on demand).
 * Never rendered for non-operators, never displays a reassuring zero while
 * loading, offline, or unavailable.
 */
function createServiceHealthPanel(deps) {
  const { el, api, ctx, registry, toast, navigator: nav } = deps;
  // Gate on the exact same directory permission as "Check service health"
  // so audit-only delegated administrators do not bypass directory rules.
  if (!registry.getPermitted('check-service-health', ctx)) return null;

  const body = el('div', { class: 'home-health-body' },
    el('p', { class: 'sub flush' }, 'Expand to check current service health.'));
  const summaryMeta = el('span', { class: 'muted' }, 'Expand to check');
  const details = el('details', { class: 'card home-health' },
    el('summary', { class: 'home-health-summary' },
      el('span', { class: 'section-h' }, 'Service health'),
      summaryMeta),
    body);

  let loadedOnce = false;
  let loading = false;

  async function refresh() {
    if (loading) return;
    loading = true;
    loadedOnce = true;
    summaryMeta.textContent = 'Checking…';
    body.replaceChildren(
      makeSkeletonList(el, 4, 'home-sk-tile', 'Checking service signals…'),
    );

    const [healthRes, alertsRes, auditRes, fleetRes, statsRes] = await Promise.all([
      api('/healthz').then((d) => ({ ok: true, data: d }), (err) => ({ ok: false, err })),
      ctx.canAction('telemetry.view')
        ? api('/api/v1/alerts').then((d) => ({ ok: true, data: d }), (err) => ({ ok: false, err }))
        : Promise.resolve({ skipped: true }),
      ctx.canView('audit')
        ? api('/api/v1/audit?limit=1').then((d) => ({ ok: true, data: d }), (err) => ({ ok: false, err }))
        : Promise.resolve({ skipped: true }),
      ctx.canView('fleet')
        ? api('/api/v1/fleet').then((d) => ({ ok: true, data: d }), (err) => ({ ok: false, err }))
        : Promise.resolve({ skipped: true }),
      ctx.canView('links') && ctx.canView('overview')
        ? api('/api/v1/stats/overview').then((d) => ({ ok: true, data: d }), (err) => ({ ok: false, err }))
        : Promise.resolve({ skipped: true }),
    ]);

    loading = false;
    if (!details.isConnected) return;

    const signals = [];

    if (healthRes.ok && healthRes.data && typeof healthRes.data === 'object') {
      if (healthRes.data.ok === true) {
        signals.push({ label: 'Service reachability', value: 'Reachable', tone: 'ok' });
      } else if (healthRes.data.ok === false) {
        signals.push({ label: 'Service reachability', value: 'Degraded', tone: 'critical' });
      } else {
        signals.push({ label: 'Service reachability', value: 'Unavailable', tone: 'unavailable' });
      }
    } else {
      const info = classifyLoadError(healthRes.err, nav);
      signals.push({
        label: 'Service reachability',
        value: info.status === 'offline' ? 'Offline' : 'Unavailable',
        tone: info.status === 'offline' ? 'offline' : 'unavailable',
      });
    }

    if (!alertsRes.skipped) {
      if (!alertsRes.ok || !Array.isArray(alertsRes.data?.alerts)) {
        signals.push({ label: 'Deployment alerts', value: 'Unavailable', tone: 'unavailable' });
      } else {
        const list = alertsRes.data.alerts;
        signals.push({
          label: 'Deployment alerts',
          value: list.length ? `${list.length} active` : 'None reported',
          tone: list.length ? 'warn' : 'ok',
        });
      }
    }

    if (!auditRes.skipped) {
      if (!auditRes.ok || !auditRes.data?.chain || typeof auditRes.data.chain.ok !== 'boolean') {
        signals.push({ label: 'Audit chain', value: 'Unavailable', tone: 'unavailable' });
      } else if (auditRes.data.chain.ok === false) {
        signals.push({
          label: 'Audit chain',
          value: auditRes.data.chain.badSeq !== undefined ? `Broken at #${auditRes.data.chain.badSeq}` : 'Broken',
          tone: 'critical',
        });
      } else {
        signals.push({ label: 'Audit chain', value: 'Verified', tone: 'ok' });
      }
    }

    if (!fleetRes.skipped) {
      const clientList = fleetRes.ok && Array.isArray(fleetRes.data?.clients) ? fleetRes.data.clients : null;
      const validClients = clientList !== null && clientList.every((c) => typeof c?.count === 'number' && Number.isFinite(c.count));
      if (!validClients) {
        signals.push({ label: 'Connected apps', value: 'Unavailable', tone: 'unavailable' });
      } else {
        const clients = clientList.reduce((sum, c) => sum + c.count, 0);
        signals.push({ label: 'Connected apps', value: `${clients} connected`, tone: 'ok' });
      }
    }

    if (!statsRes.skipped) {
      const liveVal = statsRes.ok ? statsRes.data?.links?.live : undefined;
      if (typeof liveVal !== 'number' || !Number.isFinite(liveVal)) {
        signals.push({ label: 'Live share links', value: 'Unavailable', tone: 'unavailable' });
      } else {
        signals.push({ label: 'Live share links', value: `${liveVal} live`, tone: 'ok' });
      }
    }

    const hasCritical = signals.some((s) => s.tone === 'critical');
    const hasUnavailable = signals.some((s) => s.tone === 'offline' || s.tone === 'unavailable');
    const hasProblem = hasUnavailable || signals.some((s) => s.tone === 'warn');
    const checkedAt = new Date().toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
    summaryMeta.textContent = hasCritical
      ? `Attention required · Checked ${checkedAt}`
      : hasProblem
        ? `Check details · Checked ${checkedAt}`
        : `Checked ${checkedAt}`;

    const summaryText = signals.map((s) => `${s.label}: ${s.value}`).join(' | ');
    const copyBtn = el('button', { type: 'button', class: 'btn btn-sm' }, 'Copy status summary');
    wireCopyFeedback(copyBtn, () => summaryText, {
      idleLabel: 'Copy status summary',
      copiedLabel: 'Copied \u2713',
      message: 'Status summary copied',
      toast,
    });

    const children = [
      hasUnavailable
        ? el('p', { class: 'policy-warning flush', role: 'status', 'data-home-state': 'partial-unavailable' },
            'One or more service health checks are unavailable. Do not treat missing signals as healthy.')
        : null,
      el('div', { class: 'grid tiles home-health-tiles' },
        ...signals.map((sig) => el('div', { class: `tile home-health-tile home-tone--${sig.tone}`, 'data-tone': sig.tone },
          el('div', { class: 'k' }, sig.label),
          el('div', { class: 'v home-health-val' }, sig.value)))),
      el('div', { class: 'home-health-actions' },
        el('button', { type: 'button', class: 'btn btn-sm', onclick: () => void refresh() }, 'Refresh health'),
        copyBtn,
        el('a', { class: 'btn btn-sm', href: '#/health' }, 'Health checks'),
        ctx.canView('recovery') ? el('a', { class: 'btn btn-sm', href: '#/recovery' }, 'Recovery') : null,
        ctx.canView('overview') ? el('a', { class: 'btn btn-sm', href: '#/overview' }, 'Open full Overview') : null),
    ].filter(Boolean);

    body.replaceChildren(...children);
  }

  details.addEventListener('toggle', () => {
    if (details.open && !loadedOnce) void refresh();
  });

  return details;
}

/**
 * Main Home view renderer registered under VIEWS.home in console/app.js.
 */
export async function renderHomeTasksView(main, params, deps = {}) {
  const {
    el,
    api,
    session,
    instanceName = 'Lolly Work',
    navIcon,
    openSpotlight,
    navigate = (href) => {
      if (typeof location !== 'undefined') location.hash = href;
    },
    lollyHref,
    when,
    announce = () => {},
    toast = () => {},
    registry = defaultActionRegistry,
    win = typeof window !== 'undefined' ? window : globalThis,
    navigator: nav = win?.navigator,
    storage = safeLocalStorage(win),
  } = deps;

  const ctx = normalizeAccessContext({
    session,
    canView: deps.canView,
    canAction: deps.canAction,
    features: deps.features,
  });
  const roleName = describeCurrentRole(ctx);

  const taskId = params?.get?.('task')?.trim() || '';
  if (taskId) {
    await renderTaskQuestionView(main, taskId, {
      partnerReview: deps.partnerReview,
      params,
      el,
      api,
      ctx,
      registry,
      instanceName,
      roleName,
      navIcon,
      navigate,
      announce,
      toast,
      win,
      navigator: nav,
    });
    return;
  }

  const permitted = registry.listPermitted(ctx);
  let pinnedIds = readPinnedActionIds(session, storage);
  let filterText = '';

  const isMac = /Mac|iPhone|iPad/i.test(nav?.platform ?? '');
  const kbdHint = isMac ? '\u2318K' : 'Ctrl+K';

  const searchBtn = el('button', {
    type: 'button',
    class: 'btn home-search-btn',
    onclick: () => openSpotlight?.(''),
  },
  typeof navIcon === 'function'
    ? navIcon('search')
    : svgIcon('<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>', 'nav-ico', '1.75', main?.ownerDocument ?? document),
  el('span', {}, 'Search tasks & sections'),
  el('kbd', { class: 'chrome-kbd' }, kbdHint));

  const filterInput = el('input', {
    type: 'search',
    class: 'home-filter-input',
    placeholder: 'Filter your permitted tasks…',
    'aria-label': 'Filter your permitted tasks',
    autocomplete: 'off',
  });

  const pinnedHost = el('section', {
    class: 'home-section home-pinned',
    'aria-label': 'Pinned actions',
    hidden: '',
  });
  const gridHost = el('div', {
    class: 'home-task-grid',
    role: 'list',
    'aria-label': 'Permitted tasks',
  });

  function togglePin(action) {
    const exists = pinnedIds.includes(action.id);
    pinnedIds = writePinnedActionIds(
      session,
      exists ? pinnedIds.filter((id) => id !== action.id) : [...pinnedIds, action.id],
      storage,
    );
    paintPinned();
    paintTasks();
    announce(exists ? `Unpinned ${action.title}` : `Pinned ${action.title}`);
  }

  function paintPinned() {
    const pinnedActions = pinnedIds
      .map((id) => permitted.find((a) => a.id === id && a.pinnable))
      .filter(Boolean);
    if (!pinnedActions.length) {
      pinnedHost.hidden = true;
      pinnedHost.replaceChildren();
      return;
    }
    pinnedHost.hidden = false;
    pinnedHost.replaceChildren(
      el('h2', { class: 'home-section-heading' }, 'Pinned'),
      el('div', { class: 'home-pinned-row' },
        ...pinnedActions.map((action) => el('div', { class: 'home-pinned-item' },
          el('a', {
            class: 'btn home-pinned-link',
            href: resolveActionHref(action, ctx),
            'data-pinned-action': action.id,
          },
          typeof navIcon === 'function' ? navIcon(action.icon || 'home') : null,
          action.title),
          el('button', {
            type: 'button',
            class: 'btn btn-sm home-unpin-btn',
            'aria-label': `Unpin ${action.title}`,
            onclick: () => togglePin(action),
          }, '×')))),
    );
  }

  function paintTasks() {
    const visible = filterText.trim()
      ? registry.search(filterText, ctx)
      : permitted;

    if (!visible.length) {
      const clearBtn = filterText.trim()
        ? el('button', {
            type: 'button',
            class: 'btn',
            onclick: () => {
              filterText = '';
              filterInput.value = '';
              paintTasks();
              filterInput.focus();
            },
          }, 'Show all permitted tasks')
        : null;
      gridHost.replaceChildren(
        el('div', { class: 'card home-state-card home-state--no-matches', role: 'status', 'data-home-state': 'no-matches' },
          el('p', { class: 'sub flush' }, filterText.trim()
            ? `No permitted tasks match "${filterText.trim()}".`
            : 'No console tasks are available for this account.'),
          clearBtn ? el('div', { class: 'home-state-actions' }, clearBtn) : null),
      );
      return;
    }

    const cards = visible.map((action) => {
      const isPinned = pinnedIds.includes(action.id);
      const href = resolveActionHref(action, ctx);
      const link = el('a', {
        class: 'home-task-link',
        href,
        'data-task-id': action.id,
        'data-state': 'idle',
        onpointerdown: (ev) => { ev.currentTarget.setAttribute('data-state', 'pressed'); },
        onpointerup: (ev) => { ev.currentTarget.setAttribute('data-state', 'idle'); },
        onpointerleave: (ev) => { ev.currentTarget.setAttribute('data-state', 'idle'); },
      },
      el('span', { class: 'home-task-icon', 'aria-hidden': 'true' },
        typeof navIcon === 'function' ? navIcon(action.icon || 'home') : null),
      el('span', { class: 'home-task-copy' },
        el('span', { class: 'home-task-title' }, action.title),
        action.summary ? el('span', { class: 'muted home-task-summary' }, action.summary) : null));

      const pinBtn = action.pinnable
        ? el('button', {
            type: 'button',
            class: `btn btn-sm home-pin-btn${isPinned ? ' is-pinned' : ''}`,
            'aria-pressed': String(isPinned),
            'aria-label': isPinned ? `Unpin ${action.title}` : `Pin ${action.title}`,
            'data-pin-task': action.id,
            onclick: () => togglePin(action),
          }, isPinned ? 'Pinned' : 'Pin')
        : null;

      return el('article', { class: 'card home-task-card', role: 'listitem' }, link, pinBtn);
    });

    gridHost.replaceChildren(...cards);
  }

  // Calm arrow-key movement within the opted-in task grid (Plan 418 convention).
  gridHost.addEventListener('keydown', (event) => {
    const keys = ['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp'];
    if (!keys.includes(event.key)) return;
    const links = [...gridHost.querySelectorAll('.home-task-link')];
    const idx = links.indexOf(event.target);
    if (idx < 0 || !links.length) return;
    event.preventDefault();
    const delta = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : -1;
    const next = links[(idx + delta + links.length) % links.length];
    next?.focus();
  });

  filterInput.addEventListener('input', () => {
    filterText = filterInput.value;
    paintTasks();
  });

  paintPinned();
  paintTasks();

  const header = el('header', { class: 'home-header' },
    el('div', { class: 'home-header-top' },
      el('div', { class: 'home-meta' },
        el('span', { class: 'home-instance' }, instanceName),
        el('span', { class: 'chip home-role-chip' }, roleName)),
      searchBtn),
    el('h1', { class: 'flush' }, 'What do you need to do?'),
    el('div', { class: 'home-toolbar' }, filterInput),
  );

  const memberWork = createMemberWorkSection({
    el,
    api,
    ctx,
    registry,
    navIcon,
    lollyHref,
    when,
    navigator: nav,
  });

  const serviceHealth = createServiceHealthPanel({
    el,
    api,
    ctx,
    registry,
    toast,
    navigator: nav,
  });

  main.replaceChildren(
    header,
    pinnedHost,
    el('section', { class: 'home-section', 'aria-label': 'Tasks' }, gridHost),
    ...(memberWork ? [memberWork] : []),
    ...(serviceHealth ? [serviceHealth] : []),
  );

  // Restore focus cleanly when returning from a task's first question (Back/Cancel).
  try {
    const returnTask = win.sessionStorage?.getItem('lw-home-return-task');
    if (returnTask) {
      win.sessionStorage.removeItem('lw-home-return-task');
      const cardLink = gridHost.querySelector(`[data-task-id="${returnTask}"]`);
      if (cardLink) {
        cardLink.setAttribute('data-state', 'returned');
        cardLink.focus();
      }
    }
  } catch {
    // Ignore restricted sessionStorage.
  }
}
