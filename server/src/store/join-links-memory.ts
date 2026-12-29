// SPDX-License-Identifier: MPL-2.0
/** Open invite links in the memory driver (store/join-links.ts). */
import type { JoinLinkRecord, JoinLinkStore } from './join-links.ts';
import type { InvitationRecord } from './types.ts';

export function memoryJoinLinks(d: {
  invitations: Map<string, InvitationRecord>;
  activeInvitation(email: string): InvitationRecord | null | undefined;
  copyInvitation(rec: InvitationRecord): InvitationRecord;
  joinLinks: Map<string, JoinLinkRecord>;
}): JoinLinkStore {
  const { invitations, activeInvitation, copyInvitation, joinLinks } = d;
  const newestFirst = (a: JoinLinkRecord, b: JoinLinkRecord): number => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id);
  return {
  async createJoinLink(rec) {
    const row: JoinLinkRecord = { ...rec, groups: [...new Set(rec.groups)], joined: 0 };
    joinLinks.set(row.id, row);
    return structuredClone(row);
  },
  async listJoinLinks() {
    return [...joinLinks.values()].sort(newestFirst).map((r) => structuredClone(r));
  },
  async getJoinLink(id) {
    const r = joinLinks.get(id);
    return r ? structuredClone(r) : null;
  },
  async updateJoinLink(id, change) {
    const r = joinLinks.get(id);
    if (!r || r.revokedAt) return null;
    const next: JoinLinkRecord = { ...r, ...(change.expiresAt ? { expiresAt: change.expiresAt } : {}) };
    if (change.name === null) delete next.name; else if (change.name !== undefined) next.name = change.name;
    if (change.maxPeople === null) delete next.maxPeople; else if (change.maxPeople !== undefined) next.maxPeople = change.maxPeople;
    joinLinks.set(id, next);
    return structuredClone(next);
  },
  async revokeJoinLink(id, at) {
    const r = joinLinks.get(id);
    if (!r || r.revokedAt) return null;
    const next = { ...r, revokedAt: at };
    joinLinks.set(id, next);
    return structuredClone(next);
  },
  async claimJoinLink(linkId, person) {
    const link = joinLinks.get(linkId);
    const at = Date.parse(person.at);
    if (!link || link.revokedAt) return { ok: false, reason: 'gone' };
    if (Date.parse(link.expiresAt) <= at) return { ok: false, reason: 'ended' };
    const email = person.email.trim().toLowerCase();
    const existing = activeInvitation(email);
    if (existing && (existing.acceptedAt || !existing.expiresAt || Date.parse(existing.expiresAt) > at)) return { ok: false, reason: 'invited' };
    if (link.maxPeople !== undefined && link.joined >= link.maxPeople) return { ok: false, reason: 'full' };
    if (existing) invitations.set(existing.id, { ...existing, revokedAt: person.at });
    const row: InvitationRecord = {
      id: person.invitationId, email, groups: [...link.groups], invitedBy: link.createdBy, createdAt: person.at,
      expiresAt: person.until, projects: [], linkVersion: 1, createdVia: 'link', joinLinkId: link.id,
    };
    invitations.set(row.id, row);
    const next = { ...link, joined: link.joined + 1 };
    joinLinks.set(link.id, next);
    return { ok: true, link: structuredClone(next), invitation: copyInvitation(row) };
  },
  async invitationsEverFor(emails) {
    const wanted = new Set(emails.map((e) => e.trim().toLowerCase()));
    return [...invitations.values()].filter((r) => wanted.has(r.email)).map(copyInvitation);
  },
  };
}
