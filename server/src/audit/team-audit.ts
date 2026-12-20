// SPDX-License-Identifier: MPL-2.0
import { verifyChain, type AuditEvent, type AuditEventBody } from './chain.ts';
import { privateAuditBody } from './privacy.ts';
import { evaluate, type PrincipalCtx } from '../rbac/evaluate.ts';
import { projectAccess } from '../rbac/project-access.ts';
import { sha256Hex } from '../lib/crypto.ts';
import type { Store } from '../store/types.ts';

export interface TeamFilters {
  teams: string[];
  mode: 'members' | 'resources';
  since: string;
  until: string;
  timezone: string;
  includeCurrent: boolean;
}

export interface Snapshot {
  filters: TeamFilters;
  asOf: string;
  head: string;
  seq: number;
  anchor: number;
  roster: string;
  auditDays: number;
}

export class InvestigationError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
function denied(): never { throw new InvestigationError(403, 'Team audit access denied.'); }
function stale(): never { throw new InvestigationError(410, 'The snapshot is no longer available. Run the search again.'); }
const iso = (ms: number) => new Date(ms).toISOString();
const instant = /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/;
const validTime = (s: string) => instant.test(s) && Number.isFinite(Date.parse(s.slice(0, 10) + 'T00:00:00Z')) && Number.isFinite(Date.parse(s))
  && iso(Date.parse(s.slice(0, 10) + 'T00:00:00Z')).startsWith(s.slice(0, 10));

export function teamFilters(params: URLSearchParams): TeamFilters {
  const teams = [...new Set(params.getAll('team'))];
  const mode = params.get('mode');
  const since = params.get('since') ?? '', until = params.get('until') ?? '';
  const timezone = params.get('timezone') ?? 'UTC';
  if (!teams.length || teams.length > 8 || teams.some(t => !/^(group|project):[^\x00-\x1f@]{1,120}$/.test(t) || /%40/i.test(t))
    || (mode !== 'members' && mode !== 'resources') || !validTime(since) || !validTime(until) || Date.parse(since) >= Date.parse(until)) {
    throw new InvestigationError(400, 'Choose a team, a question and increasing timestamps with UTC offsets.');
  }
  try { new Intl.DateTimeFormat('en', { timeZone: timezone }); }
  catch { throw new InvestigationError(400, 'Choose a valid time zone.'); }
  return { teams, mode, since: iso(Date.parse(since)), until: iso(Date.parse(until)), timezone,
    includeCurrent: mode === 'members' && params.get('current') === '1' };
}

interface Gap { since: string; until: string; reason: string; team?: string }
interface Fact {
  id: string; at: string; actor: string; authority?: string; subject: string;
  action: string; outcome: string; basis: 'historical' | 'resource' | 'current-only';
}
const user = (id: unknown) => typeof id === 'string' && /^[\w.-]+$/.test(id) ? 'user:' + id : '';
const authorityOf = (e: AuditEventBody) => {
  if (e.actor.startsWith('user:')) return e.actor;
  const by = e.payload?.invitedBy;
  return e.actor.startsWith('agent:') && typeof by === 'string' && /^user:[\w.-]+$/.test(by) ? by : '';
};

// Replay only server-authored membership facts. A display name, a project
// viewer, and a count-only SCIM patch are never evidence of a person joining.
function membership(team: string, start: number, end: number, gaps: Gap[]) {
  const project = team.startsWith('project:');
  const name = team.slice(team.indexOf(':') + 1);
  const programme = name.startsWith('programme-') ? 'programme:' + name.slice(10) : '';
  const company = name.startsWith('company-') ? name.slice(8) : '';
  const members = new Map<string, number>();
  let owner = '';
  let unknown: number | null = start;
  function closeGap(at: number) {
    if (unknown !== null && unknown < at) gaps.push({ team, since: iso(unknown), until: iso(at), reason: 'membership unknown' });
    unknown = null;
  }
  function reset(at: number, complete: boolean) {
    members.clear();
    owner = '';
    if (complete) closeGap(at);
    else unknown ??= Math.max(start, at);
  }
  function update(e: AuditEvent, at: number) {
    const p = e.payload ?? {};
    if (['user.offboard', 'user.delete', 'user.erase'].includes(e.action)) {
      members.delete(e.subject);
      if (owner === e.subject) owner = '';
    }
    if (project) {
      if (e.subject !== team) return;
      const id = user(p.userId);
      if (e.action === 'project.create') {
        reset(at, !!authorityOf(e));
        owner = authorityOf(e);
      } else if (e.action === 'project.transfer') {
        owner = user(p.to);
        if (!owner) unknown ??= Math.max(start, at);
      } else if (e.action === 'project.member.add' && id) {
        if (!p.from) members.set(id, Infinity);
        else if (!members.has(id)) unknown ??= Math.max(start, at);
      } else if (e.action === 'project.member.remove') members.delete(id);
      else if (e.action === 'project.member.expiry' && id) {
        members.set(id, p.expiresAt === null ? Infinity : Date.parse(String(p.expiresAt)));
      }
      return;
    }
    if (e.subject === team && ['group.create', 'group.delete', 'scim.group.create', 'scim.group.patch', 'scim.group.delete'].includes(e.action)) {
      reset(at, e.action === 'group.create');
    }
    if (e.action === 'user.local-groups' && Array.isArray(p.localGroups)) {
      if (p.localGroups.includes(name)) members.set(e.subject, Infinity);
      else members.delete(e.subject);
    }
    if (e.action === 'invite.accept' && !p.groupsNotApplied && Array.isArray(p.groups) && p.groups.includes(name)) {
      members.set(e.actor, Infinity);
    }
    if ((programme && e.subject === programme && e.action === 'programme.create')
      || (company && p.company === company && e.subject.startsWith('programme:') && e.action === 'programme.company.create')) reset(at, true);
    if (e.action === 'programme.member.reopen' && e.subject.startsWith('user:')
      && ((Array.isArray(p.groups) && p.groups.includes(name))
        || (programme && Array.isArray(p.memberships) && p.memberships.includes(programme.slice(10))))) {
      members.set(e.subject, Infinity);
    }
    const partner = (programme && e.subject === programme) || (company && p.company === company);
    if (partner && e.action === 'programme.member.add' && user(p.user)) {
      members.set(user(p.user), p.endsAt ? Date.parse(String(p.endsAt)) : Infinity);
    }
    if ((partner && e.action === 'programme.member.end')
      || (e.action === 'programme.member.leave' && Array.isArray(p.removed) && p.removed.includes(name))) members.delete(user(p.user));
    if ((programme && e.subject === programme && e.action === 'programme.delete')
      || (company && p.company === company && e.action === 'programme.company.delete')) reset(at, false);
  }
  return { update, finish: () => closeGap(end),
    has: (actor: string, at: number) => !!actor && (actor === owner || at < (members.get(actor) ?? 0)),
    uncertain: () => unknown !== null };
}

async function currentMembers(store: Store, teams: string[], reader: PrincipalCtx, now: number) {
  const roster = new Map<string, Set<string>>();
  const groups = teams.filter(t => t.startsWith('group:'));
  if (groups.length) {
    const users = await store.listUsers();
    for (const group of groups) roster.set(group, new Set(users.filter(u => !u.disabledAt && u.groups.includes(group.slice(6))).map(u => user(u.id))));
  }
  for (const team of teams.filter(t => t.startsWith('project:'))) {
    const project = await store.getProject(team.slice(8));
    if (!project) denied();
    const account = reader.userId ? await store.getUser(reader.userId) : null;
    if (!account || projectAccess(account, project, await store.getProjectMember(project.id, account.id), now) === 'none') denied();
    const members = await store.listProjectMembers(project.id);
    roster.set(team, new Set([user(project.ownerId), ...members.filter(m => !m.expiresAt || Date.parse(m.expiresAt) > now).map(m => user(m.userId))]));
  }
  return roster;
}

function teamSelectors(teams: string[]) {
  const subjects = new Set(teams);
  for (const team of teams) {
    if (team.startsWith('group:programme-')) subjects.add('programme:' + team.slice(16));
    if (team.startsWith('group:company-')) subjects.add('company:' + team.slice(14));
  }
  return subjects;
}

const resourceMutations = new Set([
  'programme.member.leave', 'programme.exit', 'programme.exit.schedule', 'programme.exit.cancel',
  'programme.exit.change', 'programme.limits', 'programme.company.kit', 'programme.company.logo',
  'programme.company.profile.settings', 'programme.template.retire', 'session.version.save',
  'session.version.annotate', 'agent.project-invite',
]);

// Use the group visibility recorded at the time. The transition that adds
// or removes a share belongs to the timeline on either side of that change.
function resourceHistory(teams: string[]) {
  const groups = teams.filter(t => t.startsWith('group:')).map(t => t.slice(6));
  const subjects = teamSelectors(teams);
  // Legacy visibility has no grant. Keep it distinct from an unexpired
  // explicit grant so older settings-only writes cannot erase it.
  type Share = number | 'legacy';
  const shares = new Map<string, Map<string, Share>>();
  return (e: AuditEvent, at: number) => {
    const direct = e.subject.startsWith('project:');
    const project = direct ? e.subject : typeof e.payload?.projectId === 'string'
      && /^(session|file|folder|project|invite|agent)\./.test(e.action) ? 'project:' + e.payload.projectId : '';
    const visible = () => groups.some(group => {
      const share = shares.get(project)?.get(group);
      return share === 'legacy' || (share !== undefined && at < share);
    });
    const before = visible();
    if (direct && groups.length) {
      const visibility = e.payload?.visibility as { groups?: unknown } | undefined;
      const previous = shares.get(project);
      if (e.action === 'project.sharing' && Array.isArray(e.payload?.groups)) {
        const next = new Map<string, Share>();
        for (const group of groups) {
          if (Array.isArray(visibility?.groups) && visibility.groups.includes(group)) next.set(group, 'legacy');
          else if (visibility === undefined && !e.payload.groups.length && previous?.get(group) === 'legacy') next.set(group, 'legacy');
        }
        for (const grant of e.payload.groups) {
          if (groups.includes(grant?.group)) next.set(grant.group, grant.expiresAt ? Date.parse(grant.expiresAt) : Infinity);
        }
        shares.set(project, next);
      } else if (e.action === 'project.create' || e.action === 'project.update') {
        const next = new Map<string, Share>();
        if (Array.isArray(visibility?.groups)) {
          for (const group of groups) if (visibility.groups.includes(group)) next.set(group, previous?.get(group) ?? 'legacy');
        }
        shares.set(project, next);
      } else if (e.action === 'project.delete') shares.delete(project);
    }
    if (e.action === 'programme.view-as.end') return false;
    const changed = /[.-](create|edit|update|delete|add|remove|role|expiry|sharing|transfer|patch|restore|archive|publish|revoke|end|reopen|rename|move|write|upload)$/.test(e.action)
      || resourceMutations.has(e.action);
    return changed && (subjects.has(e.subject) || subjects.has(project) || before || visible());
  };
}

function fact(e: AuditEvent, basis: Fact['basis']): Fact {
  const body = privateAuditBody(e);
  const legacy = body.actor.startsWith('user:') && typeof body.payload?.agentId === 'string'
    && ['collab.join', 'collab.leave', 'agent.project-write'].includes(body.action);
  const actor = legacy ? 'agent:' + body.payload!.agentId : body.actor;
  const outcome = body.payload?.outcome;
  return {
    id: 'a' + e.seq, at: body.at, actor, subject: body.subject, action: body.action, basis,
    ...(actor.startsWith('agent:') ? { authority: authorityOf(body) || 'Unknown' } : {}),
    outcome: typeof outcome === 'string' && ['allowed', 'denied', 'failed', 'success', 'pending'].includes(outcome)
      ? outcome : 'Not recorded',
  };
}

export async function investigate(store: Store, reader: PrincipalCtx, input: TeamFilters | Snapshot,
  options: { now: number; auditDays: number; macKey?: string; auditSessionUpdates?: boolean }) {
  const grants = await store.listGrants();
  const allowed = (...selectors: string[]) => evaluate(reader, 'audit.export', ['*', ...selectors], grants);
  const pinned = 'filters' in input ? input : undefined;
  const filters = 'filters' in input ? input.filters : input;
  const { teams, mode, includeCurrent } = filters;
  if (!allowed(...teamSelectors(teams)) || !allowed()) denied();
  if (includeCurrent && teams.some(t => t.startsWith('group:')) && !evaluate(reader, 'grant.edit', ['*'], grants)) denied();

  const asOf = pinned?.asOf ?? iso(options.now);
  // Retention advances the anchor before trimming. Read rows first so a
  // concurrent trim can only leave extra rows below the new floor.
  const rows = await store.listAudit();
  const anchor = await store.getAuditAnchor();
  const floor = anchor?.seq ?? 0;
  if (pinned && (pinned.anchor !== floor || pinned.auditDays !== options.auditDays)) stale();
  const events = rows.filter(e => e.seq > floor && (!pinned || e.seq <= pinned.seq));
  const head = events.at(-1)?.hash ?? anchor?.hash ?? '';
  if (pinned && pinned.head !== head) stale();
  if (!verifyChain(events, anchor, options.macKey).ok) throw new InvestigationError(503, 'Audit evidence could not be verified.');
  const roster = includeCurrent ? await currentMembers(store, teams, reader, options.now) : new Map<string, Set<string>>();
  const rosterDigest = sha256Hex(JSON.stringify([...roster].map(([key, ids]) => [key, [...ids].sort()])));
  if (pinned && pinned.roster !== rosterDigest) stale();
  const snapshot: Snapshot = { filters, asOf, head, anchor: floor, seq: events.at(-1)?.seq ?? floor, roster: rosterDigest, auditDays: options.auditDays };

  const since = Date.parse(filters.since), until = Date.parse(filters.until);
  const policyStart = options.auditDays ? Date.parse(asOf) - options.auditDays * 86400000 : -Infinity;
  // An anchor has no timestamp. Never assert that the quiet interval up
  // to the first surviving row was observed or definitely purged.
  const firstRetained = anchor ? Date.parse(events[0]?.at ?? asOf) : -Infinity;
  const retained = Math.max(policyStart, firstRetained);
  const start = Math.max(since, retained), end = Math.min(until, Date.parse(asOf));
  const gaps: Gap[] = [];
  if (since < policyStart) gaps.push({ since: filters.since, until: iso(Math.min(until, policyStart)), reason: 'beyond retention' });
  const uncertain = Math.max(since, policyStart);
  if (uncertain < Math.min(firstRetained, until)) gaps.push({ since: iso(uncertain), until: iso(Math.min(firstRetained, until)), reason: 'before first retained evidence' });
  if (until > end) gaps.push({ since: iso(Math.max(since, end)), until: filters.until, reason: 'after snapshot' });
  const histories = mode === 'members' ? teams.map(t => membership(t, start, end, gaps)) : [];
  const resourceMatch = mode === 'resources' ? resourceHistory(teams) : null;
  const observed: Fact[] = [];
  // Both stores supply chain order. Break same-instant ties by sequence and
  // visit each ID once, even when several histories establish membership.
  events.sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.seq - b.seq);
  for (const event of events) {
    const at = Date.parse(event.at);
    if (at >= end) break;
    const authority = authorityOf(event);
    // A hidden removal must still stop attribution. Replay evidence internally,
    // then admit only permitted facts to the result set, totals and cursor.
    for (const history of histories) history.update(event, at);
    const changed = resourceMatch?.(event, at);
    if (at < start) continue;
    const selectors = [event.subject, event.actor, authority];
    if (typeof event.payload?.projectId === 'string') selectors.push('project:' + event.payload.projectId);
    if (typeof event.payload?.agentId === 'string') selectors.push('agent:' + event.payload.agentId);
    if (!allowed(...selectors)) continue;
    if (mode === 'resources') {
      if (changed) observed.push(fact(event, 'resource'));
    } else if (histories.some(h => h.has(authority, at))) observed.push(fact(event, 'historical'));
    else if (includeCurrent && histories.some((h, i) => h.uncertain() && roster.get(teams[i]!)?.has(authority))) {
      observed.push(fact(event, 'current-only'));
    }
  }
  for (const history of histories) history.finish();
  // A pinned search cannot keep disclosing an aged-out row between sweeps.
  if (pinned && options.auditDays && observed.some(e => Date.parse(e.at) < options.now - options.auditDays * 86400000)) stale();
  const currentOnly = observed.filter(e => e.basis === 'current-only').length;
  const coverage = { gaps, asOf, auditDays: options.auditDays,
    limits: options.auditSessionUpdates === false
      ? 'Routine saves are currently excluded by policy. Missing activity cannot be ruled out.'
      : 'Only permitted audit records are shown. Missing activity cannot be ruled out.',
    boundaries: 'Start inclusive, end exclusive',
    scope: mode === 'members' ? 'Recorded local memberships, programme joins and named project members including owners. Directory sign-in history may be unavailable.'
      : 'Recorded changes to the selected resources and projects shared with the group. Only explicit project and sharing records are included.',
    retainedFrom: Number.isFinite(retained) ? iso(retained) : null,
    observed: observed.length - currentOnly, currentOnly };
  return { snapshot, coverage, events: observed.reverse(),
    state: until <= policyStart ? 'expired' : observed.length ? 'matches' : 'empty' };
}
