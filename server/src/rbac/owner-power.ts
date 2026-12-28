// SPDX-License-Identifier: MPL-2.0
/**
 * What gives a person an owner's power, asked in one place. An admin holds
 * every action except the owner-only ones (`ownerOnlyAction`), so an admin
 * may not hand out, or sign in as, anything that reaches one: the owner role,
 * a group mapped to it, a bootstrap owner's address, or an allow grant for an
 * owner-only action on the account itself or on one of its groups.
 *
 * Used wherever a non-owner gives groups away (invitations, access requests,
 * support repairs, provisioning) and wherever a link lets its holder sign in
 * as an address (password links, the console's invite links).
 *
 * An allow grant for everyone ('*') does not count: it gives the address
 * nothing the person asking does not already have. A deny is not weighed
 * either, so taking one away later never turns a safe answer into a wrong one.
 * Pure: the caller reads the store.
 */
import { ownerOnlyAction, roleFromGroups, type Grant, type RoleGroups } from './evaluate.ts';

type Rules = { grants: readonly Grant[]; roleGroups: RoleGroups | undefined };

/** Whether an allow grant gives this principal an owner-only action. */
const holdsOwnerGrant = (principal: string, grants: readonly Grant[]): boolean =>
  grants.some((g) => g.principal === principal && g.effect === 'allow' && ownerOnlyAction(g.action));

/** The groups that make a member an owner, and those that hold a grant for an owner-only action. */
export function ownerPowerGroups(groups: readonly string[], rules: Rules): { owner: string[]; granted: string[] } {
  return {
    owner: groups.filter((g) => roleFromGroups([g], rules.roleGroups) === 'owner'),
    granted: groups.filter((g) => holdsOwnerGrant(`group:${g}`, rules.grants)),
  };
}

/** Whether whoever signs in as this address gets an owner's power: from an
 *  account that has the address, or from the groups an open invitation gives. */
export function leadsToOwnerPower(
  who: { email: string; accounts: ReadonlyArray<{ id: string; role: string; groups: readonly string[] }>; invitedGroups: readonly string[] },
  rules: Rules & { bootstrapOwners: readonly string[] },
): boolean {
  const email = who.email.trim().toLowerCase();
  if (rules.bootstrapOwners.some((o) => o.trim().toLowerCase() === email)) return true;
  if (who.accounts.some((a) => a.role === 'owner' || holdsOwnerGrant(`user:${a.id}`, rules.grants))) return true;
  const { owner, granted } = ownerPowerGroups([...who.invitedGroups, ...who.accounts.flatMap((a) => a.groups)], rules);
  return owner.length > 0 || granted.length > 0;
}
