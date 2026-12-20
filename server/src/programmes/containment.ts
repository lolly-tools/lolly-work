// SPDX-License-Identifier: MPL-2.0
import { canonicalJson, randomId, sha256Hex } from '../lib/crypto.ts';
import type { Store, UserRecord } from '../store/types.ts';
import type { ShareAudience } from '../links/audience.ts';
import type { RoomSnapshot } from '../collab/rooms.ts';
import { evaluate, type Role, type Grant } from '../rbac/evaluate.ts';
import { projectAccess } from '../rbac/project-access.ts';
import { domainOfEmail, domainStatus, liveRules } from './domains.ts';
import { EXIT_ROW_BOUND } from './exit.ts';
import { companyGroup } from './people.ts';
import { isProgrammeScoped, programmeGroup, programmeGroupsOf } from './types.ts';
import { heldBy, projectPartner, type HoldScope, type IncidentReceipt } from './hold.ts';

export type Context = {
  store: Store;
  instance: string;
  rooms?: () => RoomSnapshot[];
  allowNew: boolean;
};
export class ReviewError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
const digest = (value: unknown) => sha256Hex(canonicalJson(value));
const sorted = <T extends { id: string }>(rows: T[]) => rows.sort((a,b) => a.id.localeCompare(b.id));
const same = (a: HoldScope, b: HoldScope) => canonicalJson(a) === canonicalJson(b);
const stale = () => new ReviewError(409, 'The scope or impact changed. Review the current access again.');

export function authority(user: UserRecord, programmeId: string, grants: Grant[]) {
  const actor = { userId: user.id, groups: user.groups, role: user.role as Role };
  const resource = ['programme:' + programmeId, '*'];
  const read = !user.disabledAt && !user.id.startsWith('svc_')
    && evaluate(actor, 'programme.manage', resource, grants);
  return { read, change: read && evaluate(actor, 'programme.contain', resource, grants) };
}

// Earlier receipts may have been written by someone with wider access.
export function visibleReceipt(receipt: IncidentReceipt, actor: UserRecord, grants: Grant[]): IncidentReceipt {
  return { ...receipt, unaffected: receipt.unaffected.filter(line => {
    const retained = / retains programme-(.+)$/.exec(line);
    return !retained || authority(actor, retained[1]!, grants).read;
  }) };
}

/** Compute both sides of the hold against today's policy, including other
 * live restrictions. Unknown provenance is never inferred from an email suffix. */
export async function previewContainment(ctx: Context, actor: UserRecord, scope: HoldScope, now = Date.now()) {
  const { store } = ctx;
  const grants = await store.listGrants();
  const rights = authority(actor, scope.programmeId, grants);
  if (!rights.read) throw new ReviewError(403, 'Programme management required.');
  const [programmes, companies, users, memberships, invitations, tokens, domains, links, projects, history, holds] = await Promise.all([
    store.listProgrammes(), store.listCompanies(), store.listUsers(), store.listMemberships(), store.listInvitations(),
    store.listApiTokens(), store.listPartnerDomains(), store.listAllLinks(), store.listProjects(), store.containmentHistory(), store.activeHolds(),
  ]);
  const readable = new Set(programmes.filter(p => authority(actor, p.id, grants).read).map(p => p.id));
  const visibleGroups = new Set([...Array.from(readable, programmeGroup),
    ...companies.filter(c => readable.has(c.programmeId)).map(c => companyGroup(c.id))]);
  const previous = history.findLast(r => same(r.scope, scope));
  const active = previous && previous.action !== 'lift' ? visibleReceipt(previous, actor, grants) : null;
  if (!!active !== holds.some(s => same(s, scope))) throw stale();
  const programme = programmes.find(p => p.id === scope.programmeId);
  const company = scope.companyId ? companies.find(c => c.id === scope.companyId && c.programmeId === scope.programmeId) : undefined;
  const group = programmeGroup(scope.programmeId);
  const scopeGroups = new Set([group, ...companies.filter(c => c.programmeId === scope.programmeId
    && (!scope.companyId || c.id === scope.companyId)).map(c => companyGroup(c.id))]);
  const includes = (groups: string[]) => groups.includes(group) && (!scope.companyId || groups.includes(companyGroup(scope.companyId)));
  const selected = sorted(users.filter(u => includes(u.groups) && (!scope.userId || scope.userId === u.id)
    && !u.id.startsWith('svc_') && isProgrammeScoped(u.groups, u.role)));
  if (!active && (!programme || programme.endedAt || (scope.companyId && (!company || company.endedAt)) || (scope.userId && !selected.length))) {
    throw new ReviewError(404, 'No live relationship matches this target.');
  }
  const without = holds.filter(s => !same(s, scope));
  const withHold = [...without, scope];
  const sole = new Set<string>();
  // Overlapping restrictions must not turn a multi-programme person's
  // unattributed links into this programme's credentials.
  const exclusive = new Set<string>();
  const emails = new Set(selected.map(u => u.email.toLowerCase()));
  const projectIds = new Set<string>();
  const affectedProjects = new Set<string>();
  const policyGrants = grants.filter(g => g.principal.startsWith('group:') && scopeGroups.has(g.principal.slice(6)))
    .map(g => [g.effect, g.action, g.resource, g.principal].join(' ')).sort();
  const signIns = await Promise.all(selected.map(async u => {
    const [identities, direct] = await Promise.all([store.listIdentities(u.id), store.listUserProjectMemberships(u.id)]);
    const before = projectPartner(u, without, companies, memberships, now);
    const after = projectPartner(u, withHold, companies, memberships, now);
    if (!after) sole.add(u.id);
    if (!projectPartner(u, [scope], companies, [], now)) exclusive.add(u.id);
    const directById = new Map(direct.map(m => [m.projectId, m]));
    const access = projects.flatMap(p => {
      const membership = directById.get(p.id);
      const normal = before ? projectAccess(before, p, membership, now) : 'none';
      const held = after ? projectAccess(after, p, membership, now) : 'none';
      if (normal === 'none' && held === 'none' && p.ownerId !== u.id) return [];
      projectIds.add(p.id);
      if (normal !== held) affectedProjects.add(p.id);
      return [{ projectId: p.id, normal, held }];
    }).sort((a,b) => a.projectId.localeCompare(b.projectId));
    const others = programmeGroupsOf(after?.groups ?? []).filter(g => g !== group && visibleGroups.has(g));
    return { id: u.id, email: u.email, disabled: !!u.disabledAt, sessionEpoch: u.sessionEpoch,
      identities: identities.map(i => ({ provider: i.idp, email: i.email, verified: i.emailVerified })),
      groups: u.groups.filter(g => visibleGroups.has(g)).sort(),
      otherProgrammes: others, access, signInHeld: !after, direct: direct.sort((a,b) => a.projectId.localeCompare(b.projectId)) };
  }));
  const duplicateCompanies = company ? sorted(companies.filter(c => readable.has(c.programmeId) && c.id !== company.id && c.name.trim().toLowerCase() === company.name.trim().toLowerCase()))
    .map(c => ({ id: c.id, programmeId: c.programmeId, name: c.name })) : [];
  const automaticEnrolment = domains.flatMap(d => d.rules.filter(rule => rule.programmeId === scope.programmeId
    && (!scope.companyId || rule.companyId === scope.companyId) && (!scope.userId || selected.some(u => domainOfEmail(u.email) === d.domain)))
    .map(rule => ({ domain: d.domain, rule, status: domainStatus(d), live: liveRules(d, now).includes(rule) })))
    .sort((a,b) => a.domain.localeCompare(b.domain));
  const selectors = [...new Set([...selected.map(u => domainOfEmail(u.email)), ...automaticEnrolment.map(r => r.domain)])].filter(Boolean).sort()
    .map(domain => ({ domain, staffShareDomain: users.some(u => domainOfEmail(u.email) === domain && !isProgrammeScoped(u.groups, u.role)) }));
  const invites = sorted(invitations.filter(i => !i.revokedAt && !i.acceptedAt && includes(i.groups)
    && (!scope.userId || emails.has(i.email)) && (!i.expiresAt || Date.parse(i.expiresAt) > now)))
    .map(i => ({ id: i.id, email: i.email, groups: i.groups.filter(g => visibleGroups.has(g)), expiresAt: i.expiresAt, version: i.linkVersion }));
  const placed = sorted(tokens.filter(t => heldBy([scope], t.groups ?? []) && !t.revokedAt))
    .map(t => ({ id: t.id, label: t.label, groups: t.groups?.filter(g => visibleGroups.has(g)), expiresAt: t.expiresAt, expired: !!t.expiresAt && Date.parse(t.expiresAt) <= now }));
  const ids = new Set(selected.map(u => u.id));
  const scopedIssuers = new Set(placed.map(t => 'svc_' + t.id));
  const containedGroups = scope.companyId ? new Set([companyGroup(scope.companyId)]) : scopeGroups;
  const scopedAudience = (a?: ShareAudience) =>
    !scope.userId && a?.mode === 'restricted' && a.users.length === 0 && a.groups.length > 0 && a.groups.every(g => containedGroups.has(g));
  const sharedLinks = await Promise.all(sorted(links.filter(l => (ids.has(l.createdBy) || scopedIssuers.has(l.createdBy)
    || scopedAudience(l.target.audience)) && !l.revokedAt && l.exp * 1000 > now)).map(async l => {
    const projectId = l.projectId ?? l.target.projectInvite?.projectId ?? (l.target.sessionId ? (await store.getSession(l.target.sessionId))?.projectId : undefined);
    const revoke = exclusive.has(l.createdBy) || scopedIssuers.has(l.createdBy) || scopedAudience(l.target.audience) || (!!projectId && signIns.some(u => u.id === l.createdBy
      && u.access.some(a => a.projectId === projectId && a.normal !== 'none' && a.held === 'none')));
    return { id: l.id, kind: l.kind, creator: l.createdBy, sessionId: l.target.sessionId, projectId, revoke, expires: l.exp };
  }));
  const rooms = ctx.rooms?.();
  const liveRooms = rooms ? (await Promise.all(rooms.map(async r => {
    const session = await store.getSession(r.sessionId);
    return active?.rooms.includes(r.sessionId) || (session && affectedProjects.has(session.projectId)) || sharedLinks.some(l => l.sessionId === r.sessionId && l.revoke)
      ? { id: r.sessionId, seats: r.memberCount } : null;
  }))).filter(r => r !== null).sort((a,b) => a.id.localeCompare(b.id)) : null;
  // A revoked service principal can still have an in-flight delivery.
  const revoked = new Set(history.filter(r => r.incident === active?.incident).flatMap(r => r.revokedTokens));
  const principals = [...selected.map(u => 'user:' + u.id), ...[...new Set([...revoked, ...placed.map(t => t.id)])].flatMap(id => ['service:svc_' + id, 'user:svc_' + id])];
  const scheduledDeliveries = sorted((await Promise.all(principals.map(p => store.listDeliveries(p)))).flat()
    .filter(d => !['cancelled', 'rejected', 'delivered'].includes(d.state))).map(d => ({
      id: d.id, principal: d.principal, state: d.state, destination: d.destinationId, updatedAt: d.updatedAt,
      held: d.principal.includes(':svc_') || sole.has(d.principal.slice(5)) || signIns.some(u => d.principal === 'user:' + u.id
        && u.access.some(a => a.projectId === d.projectSource?.projectId && a.normal !== 'none' && a.held === 'none')),
    }));
  const overBound = selected.filter(u => sharedLinks.filter(l => l.creator === u.id).length > EXIT_ROW_BOUND).map(u => u.id);
  const unaffected = [...signIns.flatMap(u => u.otherProgrammes.map(p => u.id + ' retains ' + p)),
    'Project ownership and published assets stay in place.', 'Staff sharing a domain are outside this restriction.'];
  const unsupported = ['External provider completion and downloaded copies cannot be recalled.',
    'Anonymous recipients, forwarded copies and independent public links cannot be identified.',
    'Cross-server room eviction, cached responses and in-flight work are unverified.',
    'Separate document and account agent credentials require review.'];
  if (!liveRooms) unsupported.push('Live room inventory is unavailable on this server.');
  if (sharedLinks.some(l => !l.revoke) || scheduledDeliveries.some(d => !d.held)) unsupported.push('Unattributed links or deliveries remain available. Review them separately.');
  if (signIns.some(u => u.otherProgrammes.length)) unsupported.push('Private projects and direct grants without a programme audience may still be available.');
  const impact = {
    scope, instance: ctx.instance, programme: programme?.name, team: programme?.team, company: company?.name,
    duplicateCompanies, signIns, policyGrants, selectors, automaticEnrolment, invitations: invites, tokens: placed,
    projects: sorted(projects.filter(p => projectIds.has(p.id))).map(p => ({ id: p.id, name: p.name, owner: p.ownerId })),
    sharedLinks, scheduledDeliveries, liveRooms, overBound, unaffected, unsupported, active,
    mayHold: rights.change && ctx.allowNew && !active, mayLift: rights.change && !!active,
  };
  const reviewedLinks = new Set(sharedLinks.map(l => l.id));
  const version = digest({ impact, actor: [actor.id, actor.sessionEpoch], programme, company, history: history.length,
    linkTargets: links.filter(l => reviewedLinks.has(l.id)).map(l => digest([l.id, l.target])).sort(),
    grants: grants.map(canonicalJson).sort(), companies: sorted(companies.filter(c => c.programmeId === scope.programmeId)),
    memberships: memberships.filter(m => m.programmeId === scope.programmeId || emails.has(m.email)).map(canonicalJson).sort(),
    policy: sorted(projects.filter(p => projectIds.has(p.id))), identities: selected.map(u => [u.id, u.groups, u.role, u.telemetryConsent]) });
  return { ...impact, version };
}

export async function changeContainment(ctx: Context, actorId: string, scope: HoldScope, request: {
  key: string; expires: number; action: IncidentReceipt['action']; version: string; reason: string; reviewOwner: string;
}, authenticate: () => Promise<UserRecord | null>) {
  const key = digest([ctx.instance, actorId, request.key]);
  const requestHash = digest({ scope, request });
  return ctx.store.commitContainment(key, async prior => {
    const actor = await authenticate();
    if (!actor || actor.id !== actorId || !authority(actor, scope.programmeId, await ctx.store.listGrants()).change) {
      throw new ReviewError(403, 'Current session and containment permission required.');
    }
    if (prior) {
      if (prior.requestHash !== requestHash) throw stale();
      return prior;
    }
    if (request.expires <= Date.now()) throw stale();
    const impact = await previewContainment(ctx, actor, scope).catch(error => {
      if (error instanceof ReviewError && error.status === 404) throw stale();
      throw error;
    });
    const { action, version, reason, reviewOwner } = request;
    if (impact.version !== version || (action === 'hold' ? !impact.mayHold : !impact.mayLift)) throw stale();
    const revokedTokens = action === 'verify' ? [] : impact.tokens.map(t => t.id);
    const revokedLinks = action !== 'verify' ? impact.sharedLinks.filter(l => l.revoke).map(l => l.id) : [];
    const endSessions = action === 'hold' || action === 'lift' ? impact.signIns.filter(u => u.signInHeld).map(u => u.id) : [];
    const failed = action === 'verify' ? [...impact.tokens.map(t => 'Token needs revocation ' + t.id),
      ...impact.sharedLinks.filter(l => l.revoke).map(l => 'Link needs revocation ' + l.id)] : [];
    const fresh = await authenticate();
    if (!fresh || fresh.id !== actor.id || fresh.sessionEpoch !== actor.sessionEpoch
      || !authority(fresh, scope.programmeId, await ctx.store.listGrants()).change) {
      throw new ReviewError(403, 'Administrator authority changed during review.');
    }
    const receipt: IncidentReceipt = {
      incident: impact.active?.incident ?? 'hold_' + randomId(), scope, instance: ctx.instance, actor: actor.id,
      action, version, reason, reviewOwner, at: new Date().toISOString(), revokedTokens, revokedLinks, endSessions,
      rooms: impact.liveRooms?.map(r => r.id) ?? impact.active?.rooms ?? [],
      deliveries: impact.scheduledDeliveries.map(d => d.id),
      confirmed: action === 'lift' ? ['Restriction removed. Current policy applies. No grants or credentials restored.',
        ...revokedTokens.map(id => 'Token revoked ' + id), ...revokedLinks.map(id => 'Link revoked ' + id)]
        : ['Scoped sign-in and project checks active.', 'Invitation and automatic enrolment checks active.', 'Delivery checks active before dispatch.',
          ...impact.signIns.map(u => (u.signInHeld ? 'Sign-in restricted ' : 'Programme access filtered ') + u.id),
          ...impact.invitations.map(i => 'Invitation restricted ' + i.id),
          ...impact.scheduledDeliveries.filter(d => d.held && d.state !== 'delivering').map(d => 'Dispatch restricted ' + d.id),
          ...revokedTokens.map(id => 'Token revoked ' + id), ...revokedLinks.map(id => 'Link revoked ' + id)],
      failed, unaffected: impact.unaffected,
      pending: [...impact.unsupported,
        ...impact.sharedLinks.filter(l => !l.revoke).map(l => 'Review shared link ' + l.id),
        ...impact.scheduledDeliveries.filter(d => !d.held).map(d => 'Review delivery ' + d.id), ...(impact.liveRooms ?? []).map(r => 'Check room ' + r.id + ' after heartbeat.'),
        ...impact.scheduledDeliveries.filter(d => d.state === 'delivering').map(d => 'Check provider for ' + d.id)],
    };
    return { key, requestHash, receipt };
  });
}
