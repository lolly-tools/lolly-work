// SPDX-License-Identifier: MPL-2.0
import type { Store, UserRecord, ApiTokenRecord } from '../store/types.ts';
import type { DeliveryRecord } from '../delivery/types.ts';
import { companyGroup, type CompanyRecord, type MembershipRecord } from './people.ts';
import { isProgrammeScoped, programmeGroup, isProgrammeGroup, isCompanyGroup, PARTNER_GROUP } from './types.ts';

export interface HoldScope {
  programmeId: string;
  companyId?: string;
  userId?: string;
}

export interface IncidentReceipt {
  incident: string;
  scope: HoldScope;
  instance: string;
  actor: string;
  at: string;
  reason: string;
  reviewOwner: string;
  action: 'hold' | 'lift' | 'retry' | 'verify';
  version: string;
  confirmed: string[];
  pending: string[];
  failed: string[];
  unaffected: string[];
  revokedTokens: string[];
  /** Credential ids and worker paths retained across verification attempts. */
  deliveries: string[];
  rooms: string[];
  revokedLinks: string[];
  endSessions: string[];
}

export interface ContainmentCommand {
  key: string;
  requestHash: string;
  receipt: IncidentReceipt;
}

export function heldBy(scopes: HoldScope[], groups: string[], userId?: string): boolean {
  return scopes.some(s => (!s.userId || s.userId === userId)
    && groups.includes(s.companyId ? companyGroup(s.companyId) : programmeGroup(s.programmeId)));
}

// An invitation may carry several relationships. Leave it usable when it
// also admits another programme. Each request still filters out held groups.
export function invitationHeld(scopes: HoldScope[], groups: string[], userId?: string): boolean {
  if (!heldBy(scopes, groups, userId)) return false;
  const blocked = new Set(scopes.filter(s => heldBy([s], groups, userId)).map(s => programmeGroup(s.programmeId)));
  return groups.filter(isProgrammeGroup).every(g => blocked.has(g));
}

export function placementGroups(s: HoldScope): string[] {
  return [programmeGroup(s.programmeId), ...(s.companyId ? [companyGroup(s.companyId)] : [])];
}

/** Filter the effective principal only. Keep the partner marker even when the
 * last programme drops out, and never write the projection back to People. */
export function projectPartner(user: UserRecord, scopes: HoldScope[], companies: CompanyRecord[], memberships: MembershipRecord[], now: number): UserRecord | null {
  if (!isProgrammeScoped(user.groups, user.role)) return user;
  const expired = memberships.filter(m => (m.userId ? m.userId === user.id : m.email === user.email.toLowerCase())
    && !m.endedAt && m.endsAt && Date.parse(m.endsAt) <= now);
  const removed = new Set<string>();
  for (const s of [...scopes, ...expired]) {
    if (s.userId && s.userId !== user.id) continue;
    const group = programmeGroup(s.programmeId);
    if (s.companyId) {
      const company = companyGroup(s.companyId);
      if (!user.groups.includes(company)) continue;
      removed.add(company);
      if (companies.some(c => c.programmeId === s.programmeId && !c.endedAt
        && user.groups.includes(companyGroup(c.id)) && !removed.has(companyGroup(c.id)))) continue;
    } else {
      for (const c of companies) if (c.programmeId === s.programmeId) removed.add(companyGroup(c.id));
    }
    removed.add(group);
  }
  const heldGroups = user.groups.filter(g => removed.has(g));
  if (!heldGroups.length) return user;
  const groups = user.groups.filter(g => !removed.has(g));
  if (!groups.some(isProgrammeGroup)) return null;
  if (!groups.includes(PARTNER_GROUP)) groups.push(PARTNER_GROUP);
  return { ...user, groups, heldGroups };
}

export async function effectivePartner(store: Store, user: UserRecord | null): Promise<UserRecord | null> {
  if (!user || !isProgrammeScoped(user.groups, user.role)) return user;
  const [scopes, memberships] = await Promise.all([store.activeHolds(), store.listMemberships(user)]);
  const companies = scopes.length || memberships.some(m => m.endsAt) ? await store.listCompanies() : [];
  return projectPartner(user, scopes, companies, memberships, Date.now());
}

export async function tokenHeld(store: Store, token: ApiTokenRecord) {
  return !!token.groups?.length && heldBy(await store.activeHolds(), token.groups);
}

/** Explicit partner audiences take precedence over ownership or a direct
 * share. Unlabelled resources have no reliable programme provenance. */
export function heldAudience(user: UserRecord, groups: string[]): boolean {
  return !!user.heldGroups?.some(g => groups.includes(g))
    && !groups.some(g => (isProgrammeGroup(g) || isCompanyGroup(g)) && user.groups.includes(g));
}

export async function deliveryHeld(store: Store, d: DeliveryRecord): Promise<boolean> {
  const service = /^(?:user|service):svc_(.+)$/.exec(d.principal);
  if (service) {
    const token = await store.getApiToken(service[1]!);
    return !token || !!token.revokedAt || !!(token.expiresAt && Date.parse(token.expiresAt) <= Date.now()) || tokenHeld(store, token);
  }
  if (!d.principal.startsWith('user:')) return false;
  const user = await effectivePartner(store, await store.getUser(d.principal.slice(5)));
  if (!user || user.disabledAt) return true;
  if (!user.heldGroups || !d.projectSource) return false;
  const project = await store.getProject(d.projectSource.projectId);
  return !project || (project.visibility !== 'private' && heldAudience(user, project.visibility.groups));
}

export const containmentAudit = (receipt: IncidentReceipt) => ({
  at: receipt.at, actor: 'user:' + receipt.actor, action: 'programme.containment.' + receipt.action,
  subject: 'incident:' + receipt.incident, payload: { receipt },
});
