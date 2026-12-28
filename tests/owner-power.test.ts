// SPDX-License-Identifier: MPL-2.0
/**
 * What gives a person an owner's power (rbac/owner-power.ts): the one answer
 * behind who may hand out a group, issue a password link or hold an
 * invitation's link.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Grant } from '../server/src/rbac/evaluate.ts';
import { leadsToOwnerPower, ownerPowerGroups } from '../server/src/rbac/owner-power.ts';

const allow = (principal: string, action: string): Grant => ({ principal, action, resource: '*', effect: 'allow' });
const rules = (grants: Grant[] = [], over: { roleGroups?: Record<string, string[]>; bootstrapOwners?: string[] } = {}) =>
  ({ grants, roleGroups: over.roleGroups ?? {}, bootstrapOwners: over.bootstrapOwners ?? [] });
const nobody = { email: 'ops@corp.example', accounts: [], invitedGroups: [] };
const account = (over: Partial<{ id: string; role: string; groups: string[] }> = {}) => ({ id: 'usr1', role: 'member', groups: [], ...over });

test('an ordinary address, account or invitation does not lead to owner power', () => {
  assert.equal(leadsToOwnerPower(nobody, rules()), false);
  assert.equal(leadsToOwnerPower({ ...nobody, accounts: [account({ role: 'admin', groups: ['admin', 'team'] })], invitedGroups: ['admin'] },
    rules([allow('group:team', 'catalog.edit'), allow('user:usr1', 'user.invite'), allow('group:other', 'token.manage')])), false);
});

test('the owner role, an owner group and a bootstrap address do', () => {
  assert.equal(leadsToOwnerPower({ ...nobody, accounts: [account({ role: 'owner' })] }, rules()), true);
  assert.equal(leadsToOwnerPower({ ...nobody, invitedGroups: ['owner'] }, rules()), true);
  assert.equal(leadsToOwnerPower({ ...nobody, invitedGroups: ['board'] }, rules([], { roleGroups: { owner: ['board'] } })), true);
  assert.equal(leadsToOwnerPower(nobody, rules([], { bootstrapOwners: ['Ops@Corp.example '] })), true);
});

test('an owner-only grant does, to the account, one of its groups or an invited group', () => {
  for (const action of ['token.manage', 'instance.config', 'scim.manage', 'catalog.provider.credential', 'catalog.provider.publish']) {
    assert.equal(leadsToOwnerPower({ ...nobody, accounts: [account()] }, rules([allow('user:usr1', action)])), true, `user grant for ${action}`);
    assert.equal(leadsToOwnerPower({ ...nobody, accounts: [account({ groups: ['ops'] })] }, rules([allow('group:ops', action)])), true, `group grant for ${action}`);
    assert.equal(leadsToOwnerPower({ ...nobody, invitedGroups: ['ops'] }, rules([allow('group:ops', action)])), true, `invited group for ${action}`);
  }
});

test('a deny and a grant for everyone are not owner power', () => {
  const deny: Grant = { principal: 'group:ops', action: 'token.manage', resource: '*', effect: 'deny' };
  assert.equal(leadsToOwnerPower({ ...nobody, invitedGroups: ['ops'] }, rules([deny, allow('*', 'token.manage')])), false);
});

test('groups are named by what gives them the power', () => {
  assert.deepEqual(ownerPowerGroups(['owner', 'ops', 'team'], rules([allow('group:ops', 'token.manage')])), { owner: ['owner'], granted: ['ops'] });
});
