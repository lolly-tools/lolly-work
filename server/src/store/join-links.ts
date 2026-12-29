// SPDX-License-Identifier: MPL-2.0
/** Open invite links as the store keeps them (migration 0115). The drivers are
 *  join-links-memory.ts and join-links-postgres.ts; what a link may do is
 *  decided in access/join-links.ts. */
import type { InvitationRecord } from './types.ts';

/** Where an open invite link made from a tool leads: the tool with the inputs
 *  it was shared with, or the guest link that carries them (`linkId`). */
export type JoinLinkOpens = { toolId: string; params?: Record<string, string>; linkId?: string };

/** An open invite link (migration 0115): one address that new people join the
 *  workspace through until it ends, is full or is turned off. */
export interface JoinLinkRecord {
  id: string;
  /** What admins call the link in the console. Never shown to who opens it. */
  name?: string;
  /** Local groups each new person joins. */
  groups: string[];
  /** What a person sees first; absent for the workspace itself. */
  opens?: JoinLinkOpens;
  /** The most new accounts the link may admit; absent for no cap. */
  maxPeople?: number;
  /** New accounts admitted so far. Erasing one does not lower it. */
  joined: number;
  expiresAt: string;
  /** 'user:<id>' of the person who made the link and answers for it. */
  createdBy: string;
  createdAt: string;
  revokedAt?: string;
}

/** Why a place on a link was not taken. 'invited' means the address already
 *  has an active invitation, and that one decides. */
export type JoinLinkClaim =
  | { ok: true; link: JoinLinkRecord; invitation: InvitationRecord }
  | { ok: false; reason: 'gone' | 'ended' | 'full' | 'invited' };

export interface JoinLinkStore {
  createJoinLink(rec: Omit<JoinLinkRecord, 'joined' | 'revokedAt'>): Promise<JoinLinkRecord>;
  /** Every link, newest first, turned-off ones included. */
  listJoinLinks(): Promise<JoinLinkRecord[]>;
  getJoinLink(id: string): Promise<JoinLinkRecord | null>;
  /** Change a link that is not turned off; null when there is none. A null
   *  `maxPeople` removes the cap and a null `name` the name. */
  updateJoinLink(id: string, change: { name?: string | null; maxPeople?: number | null; expiresAt?: string }): Promise<JoinLinkRecord | null>;
  revokeJoinLink(id: string, at: string): Promise<JoinLinkRecord | null>;
  /** Take one place on a link and write the invitation that admits the person,
   *  in one step: the link must be live at `at` and below its cap, and the
   *  address must have no active invitation (a pending one past its end makes
   *  way, as in `createInvitation`). The invitation lasts until `until`. */
  claimJoinLink(linkId: string, person: { invitationId: string; email: string; at: string; until: string }): Promise<JoinLinkClaim>;
  /** Every invitation ever written for these addresses, revoked ones included. */
  invitationsEverFor(emails: readonly string[]): Promise<InvitationRecord[]>;
}
