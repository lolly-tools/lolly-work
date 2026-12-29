// SPDX-License-Identifier: MPL-2.0
/**
 * Shared, permission-filtered action directory for Lolly Work console.
 *
 * Used by:
 *   - Home ("What do you need to do?", console/home-tasks.js)
 *   - Jump / command palette (console/spotlight.js)
 *   - Empty states and 403 recovery prompts
 *
 * Security and honesty invariants:
 *   - Fail-closed permission checks against session.console views and actions.
 *   - Hidden scopes are filtered out BEFORE search matching or counting, so
 *     unpermitted tasks never leak matches, titles, or counts.
 *   - Opening a directory entry NEVER mutates data; every entry opens either
 *     a read-only first-question picker or a read-only existing route.
 *   - Server checks remain authoritative on every API call and route.
 *   - Plans 85 to 90 can register richer routes through register() / override()
 *     without editing console/app.js.
 */

export const BUILTIN_ACTIONS = Object.freeze([
  Object.freeze({
    id: 'block-partner',
    title: 'Block a partner',
    summary: 'Find the partner person, company or programme and review their access before changing anything.',
    category: 'admin',
    icon: 'programmes',
    aliases: [
      'block partner',
      'suspend partner',
      'contain partner',
      'revoke partner',
      'end partnership',
      'partner hold',
      'stop partner access',
      'stop access temporarily',
      'review restriction',
    ],
    keywords: 'partner company programme restrict disable offboard exit containment',
    requiresViews: ['programmes'],
    requiresActions: ['programme.manage'],
    destination: '#/programmes',
    taskHref: '#/home?task=block-partner',
    returnPath: '#/home',
    pinnable: true,
    readOnlyOnOpen: true,
    firstQuestion: Object.freeze({
      prompt: 'Which partner?',
      hint: 'Filter by person, domain, company or programme. Review the exact relationship before stopping access or ending a partnership.',
      placeholder: 'Filter by person, company or programme…',
      emptyText: 'No partners match in your permitted scope.',
      emptyInstanceText: 'No partner programmes or companies have been set up on this instance yet.',
      source: 'partners',
      multiStep: true,
      steps: ['Choose partner', 'Review scope'],
      confirmLabel: 'Open partner record',
      directHref: '#/programmes',
      directLabel: 'Browse all partner programmes',
      outcomeNote: 'Read-only handoff to partner access controls. Nothing has been changed yet.',
      nextOwner: 'Programme administrator',
    }),
  }),
  Object.freeze({
    id: 'audit-team',
    title: 'Audit a team',
    summary: 'Investigate actions by members or changes to team resources.',
    category: 'admin',
    icon: 'audit',
    aliases: [
      'audit team',
      'investigate incident',
      'who did what',
      'team activity',
      'check audit log',
      'audit history',
    ],
    keywords: 'audit activity timeline incident investigation history group team export',
    requiresAnyView: ['audit', 'activity'],
    requiresActions: ['audit.export'],
    destination: '#/audit',
    resolveDestination: (ctx) => (ctx.canView('audit') ? '#/audit' : '#/activity'),
    taskHref: '#/home?task=audit-team',
    returnPath: '#/home',
    pinnable: true,
    readOnlyOnOpen: true,
    firstQuestion: Object.freeze({
      prompt: 'Which team or group?',
      hint: 'Choose a team, then set a period and decide which activity to investigate.',
      placeholder: 'Filter by team, group or project…',
      emptyText: 'No teams or groups match in your permitted scope.',
      emptyInstanceText: 'No teams, groups or projects are recorded yet.',
      source: 'teams',
      multiStep: false,
      confirmLabel: 'Open timeline',
      directHref: '#/audit',
      directLabel: 'Open full audit log',
      outcomeNote: 'Read-only timeline filtered to your chosen scope.',
      nextOwner: 'Audit reviewer',
    }),
  }),
  Object.freeze({
    id: 'help-access',
    title: 'Help someone get access',
    summary: 'Check an open access request, inspect what a person can open or review support notices.',
    category: 'support',
    icon: 'users',
    aliases: [
      'help someone get access',
      'access help',
      'why was i denied',
      'cannot open campaign',
      'cannot sign in',
      'access request',
      'invite person',
      'customer service',
      'support lookup',
    ],
    keywords: 'access request invite account denied login permission preview support help',
    requiresAnyView: ['support', 'users', 'preview', 'messages'],
    requiresAnyAction: ['user.invite', 'policy.edit', 'message.send', 'grant.edit', 'support.help'],
    destination: '#/support',
    resolveDestination: (ctx) => {
      if (ctx.canView('support')) return '#/support';
      if (ctx.canView('users')) return '#/users?tab=requests';
      if (ctx.canView('preview')) return '#/preview';
      return '#/messages';
    },
    taskHref: '#/home?task=help-access',
    returnPath: '#/home',
    pinnable: true,
    readOnlyOnOpen: true,
    firstQuestion: Object.freeze({
      prompt: 'Who needs help?',
      hint: 'Choose an open request, person or support notice within your permitted scope.',
      placeholder: 'Filter by name, email or request…',
      emptyText: 'No matching requests or people in your permitted scope.',
      emptyInstanceText: 'No open access requests or support items are waiting right now.',
      source: 'access-help',
      multiStep: false,
      confirmLabel: 'Open access details',
      directHref: '#/support',
      directLabel: 'Open Support desk',
      outcomeNote: 'Read-only lookup. No permissions or invitations change when you open a match.',
      nextOwner: 'Support or workspace administrator',
    }),
  }),
  Object.freeze({
    id: 'review-piece',
    title: 'Review a piece',
    summary: 'Inspect pending approvals waiting for your decision.',
    category: 'review',
    icon: 'approvals',
    aliases: [
      'review a piece',
      'review piece',
      'approve piece',
      'approval queue',
      'check proof',
      'sign off',
    ],
    keywords: 'approval review proof piece revision sign-off inbox waiting compare changes preview conversation',
    requiresViews: ['approvals'],
    requiresActions: ['approval.act'],
    destination: '#/approvals',
    taskHref: '#/home?task=review-piece',
    returnPath: '#/home',
    pinnable: true,
    readOnlyOnOpen: true,
    firstQuestion: Object.freeze({
      prompt: 'Which piece needs your review?',
      hint: 'Select an item waiting on you to compare versions, ask for a preview or decide without losing the thread.',
      placeholder: 'Filter by piece, requester or project…',
      emptyText: 'No pending approvals match that filter.',
      emptyInstanceText: 'Nothing is waiting for your review right now.',
      source: 'reviews',
      multiStep: false,
      confirmLabel: 'Open approval',
      directHref: '#/approvals',
      directLabel: 'Open all approvals',
      outcomeNote: 'Opens the approval screen so you can review the exact proof, compare revisions or ask for a preview before deciding.',
      nextOwner: 'Assigned reviewer',
    }),
  }),
  Object.freeze({
    id: 'manage-design-system',
    title: 'Design system',
    summary: 'Review brand settings, colours and typography.',
    category: 'admin',
    icon: 'design',
    aliases: ['edit brand', 'switch brand', 'brand settings'],
    keywords: 'design tokens palette fonts logo profile',
    requiresViews: ['design'],
    requiresAnyAction: ['brand.edit', 'brand.switch'],
    destination: '#/design',
    returnPath: '#/home',
    pinnable: true,
    readOnlyOnOpen: true,
  }),
  Object.freeze({
    id: 'manage-brand-pages',
    title: 'Brand pages',
    summary: 'Check live pages and publication history.',
    category: 'admin',
    icon: 'brand-pages',
    aliases: ['publish brand page', 'unpublish', 'brand site'],
    keywords: 'brand pages release revisions public',
    requiresViews: ['brand-pages'],
    requiresActions: ['brand.page.publish'],
    destination: '#/brand-pages',
    returnPath: '#/home',
    pinnable: true,
    readOnlyOnOpen: true,
  }),
  Object.freeze({
    id: 'open-project',
    title: 'Continue a project',
    summary: 'Open one of your projects to view recent pieces and team work.',
    category: 'member',
    icon: 'projects',
    aliases: [
      'continue a project',
      'open a project',
      'my work',
      'recent pieces',
      'assigned work',
      'team project',
    ],
    keywords: 'project piece session work design draft team',
    requiresViews: ['projects'],
    destination: '#/projects',
    taskHref: '#/home?task=open-project',
    returnPath: '#/home',
    pinnable: true,
    readOnlyOnOpen: true,
    firstQuestion: Object.freeze({
      prompt: 'Which project?',
      hint: 'Pick a project you can access to view its sessions and pieces.',
      placeholder: 'Filter by project name…',
      emptyText: 'No projects match that filter.',
      emptyInstanceText: 'No projects have been created on this instance yet.',
      source: 'projects',
      multiStep: false,
      confirmLabel: 'Open project',
      directHref: '#/projects',
      directLabel: 'View all projects',
      outcomeNote: 'Opens the project with your current access role.',
      nextOwner: 'Project member',
    }),
  }),
  Object.freeze({
    id: 'work-rendering',
    title: 'Check Work renders',
    summary: 'Find a remote render, download a result or check delivery.',
    category: 'member', icon: 'campaigns',
    aliases: ['render queue', 'remote jobs'], keywords: 'render delivery output retry',
    requiresViews: ['work-rendering'], destination: '#/work-rendering',
    returnPath: '#/home', pinnable: true, readOnlyOnOpen: true,
  }),
  Object.freeze({
    id: 'check-campaigns',
    title: 'Check a campaign',
    summary: 'Inspect scheduled campaign slots, dates and publishing status.',
    category: 'member',
    icon: 'campaigns',
    aliases: ['check a campaign', 'campaign calendar', 'scheduled posts', 'delivery schedule'],
    keywords: 'campaign calendar schedule social publish delivery',
    requiresViews: ['campaigns'],
    destination: '#/campaigns',
    returnPath: '#/home',
    pinnable: true,
    readOnlyOnOpen: true,
  }),
  Object.freeze({
    id: 'manage-assets',
    title: 'Browse brand assets',
    summary: 'Find approved brand assets, licences and design files.',
    category: 'member',
    icon: 'catalog',
    aliases: ['browse brand assets', 'find assets', 'brand library', 'asset catalog'],
    keywords: 'assets catalog library brand images logos fonts',
    requiresViews: ['catalog'],
    requiresActions: ['catalog.read'],
    destination: '#/catalog',
    returnPath: '#/home',
    pinnable: true,
    readOnlyOnOpen: true,
  }),
  Object.freeze({
    id: 'check-service-health',
    title: 'Check service health',
    summary: 'Inspect connected apps, share links, alerts and usage overview.',
    category: 'operator',
    icon: 'overview',
    aliases: ['check service health', 'service health', 'system status', 'overview', 'connected apps', 'fleet status'],
    keywords: 'health status fleet alerts telemetry overview monitoring incident',
    requiresAnyView: ['overview', 'fleet'],
    requiresAnyAction: ['telemetry.view', 'fleet.view'],
    destination: '#/overview',
    resolveDestination: (ctx) => (ctx.canView('overview') ? '#/overview' : '#/fleet'),
    returnPath: '#/home',
    pinnable: true,
    readOnlyOnOpen: true,
  }),
  Object.freeze({
    id: 'manage-permissions',
    title: 'Review permissions',
    summary: 'Inspect access grants and preview what a group can reach.',
    category: 'operator',
    icon: 'grants',
    aliases: ['review permissions', 'manage grants', 'roles and grants', 'check access rules'],
    keywords: 'grants permissions roles access control rbac policy',
    requiresViews: ['grants'],
    requiresActions: ['grant.edit'],
    destination: '#/grants',
    returnPath: '#/home',
    pinnable: true,
    readOnlyOnOpen: true,
  }),
  Object.freeze({
    id: 'configure-server',
    title: 'Check server setup',
    summary: 'Review sign-in providers, storage and server configuration.',
    category: 'operator',
    icon: 'setup',
    aliases: ['check server setup', 'server setup', 'instance config', 'configure server', 'recovery'],
    keywords: 'setup configuration oidc storage backup recovery server',
    requiresViews: ['setup'],
    requiresActions: ['instance.config'],
    destination: '#/setup',
    returnPath: '#/home',
    pinnable: true,
    readOnlyOnOpen: true,
  }),
]);

/**
 * Normalize an authorization context into strict, fail-closed predicates.
 * Omitted views/actions evaluate to false so hidden scopes never leak.
 */
export function normalizeAccessContext(input = {}) {
  const session = input?.session ?? null;
  const viewsObj = session?.console?.views && typeof session.console.views === 'object'
    ? session.console.views
    : null;
  const actionsList = Array.isArray(session?.console?.actions)
    ? session.console.actions
    : null;
  const role = String(input?.role ?? session?.user?.role ?? '');
  const features = input?.features && typeof input.features === 'object' ? input.features : {};

  const canView = typeof input?.canView === 'function'
    ? (id) => Boolean(input.canView(id))
    : (id) => Boolean(viewsObj && viewsObj[id] === true);

  const canAction = typeof input?.canAction === 'function'
    ? (action) => Boolean(input.canAction(action))
    : (action) => Boolean(actionsList && actionsList.includes(action));

  const authenticated = Boolean(input?.authenticated ?? (session && session.console));

  return { session, role, features, authenticated, canView, canAction };
}

/**
 * Evaluate whether a single action definition is permitted for the caller.
 */
export function isActionPermitted(action, rawCtx) {
  if (!action || typeof action !== 'object' || !action.id || !action.title) return false;
  const ctx = normalizeAccessContext(rawCtx);
  if (!ctx.authenticated) return false;

  if (Array.isArray(action.roles) && action.roles.length > 0) {
    if (!action.roles.includes(ctx.role)) return false;
  }

  if (Array.isArray(action.requiresViews) && action.requiresViews.length > 0) {
    if (!action.requiresViews.every((v) => ctx.canView(v))) return false;
  }

  if (Array.isArray(action.requiresAnyView) && action.requiresAnyView.length > 0) {
    if (!action.requiresAnyView.some((v) => ctx.canView(v))) return false;
  }

  if (Array.isArray(action.requiresActions) && action.requiresActions.length > 0) {
    if (!action.requiresActions.every((a) => ctx.canAction(a))) return false;
  }

  if (Array.isArray(action.requiresAnyAction) && action.requiresAnyAction.length > 0) {
    if (!action.requiresAnyAction.some((a) => ctx.canAction(a))) return false;
  }

  if (typeof action.featureAvailable === 'function') {
    try {
      if (!action.featureAvailable(ctx)) return false;
    } catch {
      return false;
    }
  }

  return true;
}

/** Resolve the effective read-only destination URL for a permitted action. */
export function resolveActionDestination(action, rawCtx) {
  const ctx = normalizeAccessContext(rawCtx);
  if (typeof action?.resolveDestination === 'function') {
    const resolved = action.resolveDestination(ctx);
    if (typeof resolved === 'string' && resolved) return resolved;
  }
  return action?.destination || '#/home';
}

/** Resolve the read-only entry href (task first question if present, else destination). */
export function resolveActionHref(action, rawCtx) {
  if (action?.firstQuestion && action?.taskHref) return action.taskHref;
  return resolveActionDestination(action, rawCtx);
}

/** Score a permitted action against a plain-text search query. */
export function scoreActionMatch(query, action) {
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return 1;
  const title = String(action.title ?? '').toLowerCase();
  const summary = String(action.summary ?? '').toLowerCase();
  const aliases = Array.isArray(action.aliases)
    ? action.aliases.map((a) => String(a).toLowerCase())
    : [];
  const keywords = String(action.keywords ?? '').toLowerCase();

  if (title === q || aliases.includes(q)) return 130;
  if (title.startsWith(q) || aliases.some((a) => a.startsWith(q))) return 105;

  const words = q.split(/\s+/).filter(Boolean);
  const haystack = `${title} ${aliases.join(' ')} ${summary} ${keywords}`;
  if (!words.every((w) => haystack.includes(w))) return 0;

  if (title.includes(q)) return 85;
  if (aliases.some((a) => a.includes(q))) return 75;
  if (keywords.includes(q)) return 60;
  return 40;
}

/**
 * Create a mutable action registry seeded with built-in actions.
 * Plans 85 to 90 can register or refine tasks without touching console/app.js.
 */
export function createActionRegistry(initialActions = BUILTIN_ACTIONS) {
  const entries = new Map();

  function validateAction(def) {
    if (!def || typeof def !== 'object') throw new Error('Action definition must be an object');
    const id = String(def.id ?? '').trim();
    const title = String(def.title ?? '').trim();
    if (!id) throw new Error('Action definition requires a non-empty id');
    if (!title) throw new Error(`Action "${id}" requires a non-empty title`);
    const destination = String(def.destination ?? '').trim();
    const taskHref = def.taskHref ? String(def.taskHref).trim() : '';
    if (!destination && !taskHref) {
      throw new Error(`Action "${id}" requires a destination or taskHref`);
    }
    return {
      ...def,
      id,
      title,
      destination: destination || taskHref,
      ...(taskHref ? { taskHref } : {}),
      returnPath: String(def.returnPath || '#/home'),
      aliases: Array.isArray(def.aliases) ? [...def.aliases] : [],
      keywords: String(def.keywords ?? ''),
      readOnlyOnOpen: def.readOnlyOnOpen !== false,
      pinnable: def.pinnable !== false,
    };
  }

  for (const item of initialActions) {
    const normalized = validateAction(item);
    entries.set(normalized.id, normalized);
  }

  function register(def) {
    const normalized = validateAction(def);
    entries.set(normalized.id, normalized);
    return normalized;
  }

  function override(id, patch) {
    const existing = entries.get(id);
    if (!existing) throw new Error(`Cannot override unknown action "${id}"`);
    return register({ ...existing, ...patch, id });
  }

  function unregister(id) {
    return entries.delete(id);
  }

  function listPermitted(rawCtx) {
    const ctx = normalizeAccessContext(rawCtx);
    const out = [];
    for (const action of entries.values()) {
      if (isActionPermitted(action, ctx)) out.push(action);
    }
    return out;
  }

  function getPermitted(id, rawCtx) {
    const action = entries.get(String(id ?? ''));
    if (!action) return null;
    return isActionPermitted(action, rawCtx) ? action : null;
  }

  function search(query, rawCtx) {
    const permitted = listPermitted(rawCtx);
    const q = String(query ?? '').trim();
    if (!q) return permitted;
    return permitted
      .map((action) => ({ action, score: scoreActionMatch(q, action) }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score)
      .map((entry) => entry.action);
  }

  function toSpotlightItems(rawCtx, opts = {}) {
    const ctx = normalizeAccessContext(rawCtx);
    const permitted = listPermitted(ctx);
    return permitted.map((action) => {
      const href = resolveActionHref(action, ctx);
      const badge = action.firstQuestion ? 'Task' : 'Open';
      return {
        id: `task:${action.id}`,
        kind: 'task',
        actionId: action.id,
        title: action.title,
        sub: action.summary || '',
        aliases: [...action.aliases],
        keywords: `${action.aliases.join(' ')} ${action.keywords}`.trim(),
        href,
        badge,
        readOnlyOnOpen: true,
        ...(typeof opts.navIcon === 'function' ? { icon: () => opts.navIcon(action.icon || 'home') } : {}),
      };
    });
  }

  function emptyStateSuggestions(rawCtx, opts = {}) {
    const exclude = new Set(Array.isArray(opts.excludeIds) ? opts.excludeIds : []);
    const limit = typeof opts.limit === 'number' && opts.limit > 0 ? opts.limit : 4;
    return listPermitted(rawCtx)
      .filter((action) => !exclude.has(action.id))
      .slice(0, limit);
  }

  return {
    register,
    override,
    unregister,
    listPermitted,
    getPermitted,
    search,
    toSpotlightItems,
    emptyStateSuggestions,
  };
}

/** Shared default registry instance for the console and Plan 85 to 90 modules. */
export const defaultActionRegistry = createActionRegistry(BUILTIN_ACTIONS);
