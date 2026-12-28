// SPDX-License-Identifier: MPL-2.0
/**
 * Who an invite link speaks for. A link that can set a password lets whoever
 * holds it sign in as the invited address, so it may do so only on the
 * authority of the person it was shown to, and never on that of someone else
 * who wrote the invitation. Pinned over real HTTP: a project's reusable link,
 * a project manager's link before and after the project leaves the
 * invitation, and the links an admin and an owner read in the console.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { boot, cookieOf, devLogin, openPage, postForm, project, type Env } from './invite-harness.ts';

const JSON_HEADERS = { 'content-type': 'application/json', 'x-lolly-client': 'web' };
const BOSS = 'boss@corp.example';

interface Invited { id: string; email: string; link: string | null; passwordSetup: boolean; linkVersion: number }

const call = (env: Env, cookie: string, method: string, path: string, body?: unknown) =>
  fetch(`${env.base}${path}`, { method, headers: { cookie, ...JSON_HEADERS }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

/** Follow a link as a signed-out person who tries to set a password through
 *  it. The role they end up with, or null when the page refuses. */
async function setPasswordThrough(env: Env, link: string): Promise<string | null> {
  const path = new URL(link).pathname;
  const page = await openPage(env.base, path);
  const form = await postForm(env.base, '/api/auth/invite', { token: path.split('/').at(-1)!, csrf: page.csrf, action: 'password' }, page.form);
  const html = await form.text();
  if (!/name="confirm"/.test(html)) {
    assert.ok(!page.html.includes('Set a password'), 'the page does not offer what the post refuses');
    return null;
  }
  const value = (name: string) => new RegExp(`name="${name}" value="([^"]+)"`).exec(html)![1]!;
  const password = 'a long enough passphrase';
  const set = await postForm(env.base, '/api/auth/password/set', { token: value('token'), csrf: value('csrf'), password, confirm: password }, cookieOf(form, 'lw_form')!);
  const session = await fetch(`${env.base}/api/auth/session`, { headers: { cookie: cookieOf(set, 'lw_session') ?? '' } });
  return ((await session.json()) as { user: { role: string } }).user.role;
}

/** An owner invites an address into a group, with the password tick. */
async function ownerInvites(env: Env, group: string): Promise<{ owner: string; invitation: Invited }> {
  const owner = await devLogin(env.base, 'owner@admin.example');
  const res = await call(env, owner, 'POST', '/api/v1/invitations', { emails: [BOSS], groups: [group], passwordSetup: true });
  assert.equal(res.status, 201, await res.clone().text());
  return { owner, invitation: ((await res.json()) as { invitations: Invited[] }).invitations[0]! };
}

/** The second dev admin, as a plain member. */
async function plainMember(env: Env): Promise<string> {
  const cookie = await devLogin(env.base, 'priya@admin.example');
  const user = (await env.store.findUsersByEmail('priya@admin.example'))[0]!;
  await env.store.upsertUserBySub({ ...user, groups: [], role: 'member' });
  return cookie;
}

test('a reusable project link never sets a password for the address typed into it', async () => {
  const env = await boot();
  await project(env, 'prj_event', 'Event materials');
  const { invitation } = await ownerInvites(env, 'admin');
  const made = await call(env, env.adminSession, 'POST', '/api/v1/projects/prj_event/invite-links', { role: 'viewer' });
  const link = (await made.json()) as { id: string; url: string };
  const at = new URL(link.url);

  const page = await openPage(env.base, at.pathname + at.search);
  const redirect = await postForm(env.base, '/api/auth/project-link',
    { id: link.id, sig: at.searchParams.get('s')!, csrf: page.csrf, action: 'new', email: BOSS }, page.form);
  assert.equal(redirect.status, 303);
  const personal = redirect.headers.get('location')!;
  assert.equal(await setPasswordThrough(env, personal), null);
  assert.equal(await env.store.getPasswordCredential(BOSS), null);
  assert.ok((await openPage(env.base, new URL(personal).pathname)).html.includes('Continue with Google'), 'a sign-in that proves the address is still offered');

  // The invitation itself is untouched: the owner's own link still works.
  assert.equal(await setPasswordThrough(env, invitation.link!), 'admin');
});

for (const step of ['while the project is on the invitation', 'once the project is off the invitation', 'once the project is archived'] as const) {
  test(`a member's project link never borrows the owner's authority: ${step}`, async () => {
    const env = await boot({ policy: { invites: { allow: 'members' } } });
    const member = await plainMember(env);
    await ownerInvites(env, 'owner');
    const own = (await (await call(env, member, 'POST', '/api/v1/projects', { name: 'Side project' })).json()) as { id: string };
    const invited = await call(env, member, 'POST', `/api/v1/projects/${own.id}/invite`, { emails: [BOSS], role: 'viewer' });
    const row = ((await invited.json()) as { results: Array<{ status: string; link: string; invitationId: string }> }).results[0]!;
    assert.equal(row.status, 'invited');
    const panel = (await (await call(env, member, 'GET', `/api/v1/projects/${own.id}/members`)).json()) as { invitations: Invited[] };
    if (step.endsWith('off the invitation')) {
      assert.equal((await call(env, member, 'DELETE', `/api/v1/projects/${own.id}/invitations/${row.invitationId}`)).status, 204);
    } else if (step.endsWith('archived')) {
      assert.equal((await call(env, member, 'PATCH', `/api/v1/projects/${own.id}`, { archived: true })).status, 200);
    }
    assert.equal(await setPasswordThrough(env, row.link), null);
    assert.equal(await env.store.getPasswordCredential(BOSS), null);
    assert.equal(panel.invitations[0]!.passwordSetup, false, 'the panel does not promise a password this link cannot set');
  });
}

test('the authority to invite is not the authority to set passwords: a member with user.invite reads links that set none', async () => {
  const env = await boot();
  const member = await plainMember(env);
  const id = (await env.store.findUsersByEmail('priya@admin.example'))[0]!.id;
  await env.store.putGrant({ principal: `user:${id}`, action: 'user.invite', resource: '*', effect: 'allow' });
  await ownerInvites(env, 'admin');
  const listed = (await (await call(env, member, 'GET', '/api/v1/invitations')).json()) as { invitations: Invited[] };
  const row = listed.invitations.find((i) => i.email === BOSS)!;
  assert.equal(row.passwordSetup, false);
  assert.equal(await setPasswordThrough(env, row.link!), null);
});

test('"Other ways to sign in" opens a page that offers no more than the first link did', async () => {
  const env = await boot();
  await project(env, 'prj_event', 'Event materials');
  const { invitation } = await ownerInvites(env, 'admin');
  const made = await call(env, env.adminSession, 'POST', '/api/v1/projects/prj_event/invite-links', { role: 'viewer' });
  const link = (await made.json()) as { id: string; url: string };
  const at = new URL(link.url);
  const page = await openPage(env.base, at.pathname + at.search);
  const redirect = await postForm(env.base, '/api/auth/project-link',
    { id: link.id, sig: at.searchParams.get('s')!, csrf: page.csrf, action: 'new', email: BOSS }, page.form);
  const reusable = new URL(redirect.headers.get('location')!).pathname.split('/').at(-1)!;
  const named = new URL(invitation.link!).pathname.split('/').at(-1)!;
  for (const [token, offered] of [[reusable, false], [named, true]] as const) {
    const start = await openPage(env.base, `/l/invite/${token}`);
    const started = await postForm(env.base, '/api/auth/invite', { token, csrf: start.csrf, action: 'start', idp: 'primary' }, start.form);
    const authorize = new URL(started.headers.get('location')!);
    env.script.nonce = authorize.searchParams.get('nonce')!;
    const back = await fetch(`${env.base}/api/auth/callback?code=c&state=${authorize.searchParams.get('state')}`,
      { headers: { cookie: cookieOf(started, 'lw_state')! }, redirect: 'manual' });
    assert.equal(back.status, 403, 'Sam is not the invited account');
    const again = /\/l\/invite\/([A-Za-z0-9_.-]+)/.exec(await back.text())![1]!;
    assert.equal((await openPage(env.base, `/l/invite/${again}`)).html.includes('Set a password'), offered);
  }
});

test('an invitation that gives owner access keeps its row for an admin and shows its link to owners only', async () => {
  const env = await boot();
  await env.store.putLocalGroup({ name: 'token-keepers', createdAt: new Date().toISOString() });
  await env.store.putGrant({ principal: 'group:token-keepers', action: 'token.manage', resource: '*', effect: 'allow' });
  for (const group of ['owner', 'token-keepers']) {
    const { owner, invitation } = await ownerInvites(env, group);
    assert.ok(invitation.link, 'the owner who invited has the link');
    const asAdmin = (await (await call(env, env.adminSession, 'GET', '/api/v1/invitations')).json()) as { invitations: Array<Invited & { status: string }> };
    const row = asAdmin.invitations.find((i) => i.id === invitation.id)!;
    assert.deepEqual([row.email, row.status, row.link, row.passwordSetup], [BOSS, 'pending', null, false]);

    // Inviting the address again answers with the same row, and a new link is the owner's to make.
    const again = await call(env, env.adminSession, 'POST', '/api/v1/invitations', { emails: [BOSS], passwordSetup: true });
    assert.equal(((await again.json()) as { invitations: Invited[] }).invitations[0]!.link, null);
    const replaced = await call(env, env.adminSession, 'POST', `/api/v1/invitations/${invitation.id}/link`, {});
    assert.equal(replaced.status, 403);
    assert.equal(((await replaced.json()) as { error: { code: string } }).error.code, 'OWNER_ONLY');
    assert.equal((await env.store.getInvitation(invitation.id))!.linkVersion, 1, 'the owner’s link still works');

    const asOwner = (await (await call(env, owner, 'GET', '/api/v1/invitations')).json()) as { invitations: Invited[] };
    assert.equal(asOwner.invitations.find((i) => i.id === invitation.id)!.link, invitation.link);
    assert.equal((await call(env, owner, 'POST', `/api/v1/invitations/${invitation.id}/link`, {})).status, 200);
    await env.store.revokeInvitation(invitation.id, new Date().toISOString());
  }

  // Every other invitation reads as before.
  const made = await call(env, env.adminSession, 'POST', '/api/v1/invitations', { emails: ['new@corp.example'], passwordSetup: true });
  const plain = ((await made.json()) as { invitations: Invited[] }).invitations[0]!;
  assert.equal(plain.passwordSetup, true);
  assert.equal(await setPasswordThrough(env, plain.link!), 'member');
});

test('an admin never reaches an owner account through an invitation, whichever admin reads the link', async () => {
  const env = await boot({ idp: { bootstrapOwners: ['first@corp.example'], admission: { emails: ['first@corp.example'] } } });
  const made = await call(env, env.adminSession, 'POST', '/api/v1/invitations', { emails: ['first@corp.example'], passwordSetup: true });
  const row = ((await made.json()) as { invitations: Invited[] }).invitations[0]!;
  assert.deepEqual([row.link, row.passwordSetup], [null, false], 'a bootstrap owner is an owner once signed in');
});

test('only an owner turns on the password step of an invitation that gives owner access', async () => {
  const env = await boot();
  const owner = await devLogin(env.base, 'owner@admin.example');
  const made = await call(env, owner, 'POST', '/api/v1/invitations', { emails: [BOSS], groups: ['owner'] });
  const { id } = ((await made.json()) as { invitations: Invited[] }).invitations[0]!;
  await call(env, env.adminSession, 'POST', '/api/v1/invitations', { emails: [BOSS], passwordSetup: true });
  assert.notEqual((await env.store.getInvitation(id))!.passwordSetup, true);
  await call(env, owner, 'POST', '/api/v1/invitations', { emails: [BOSS], passwordSetup: true });
  assert.equal((await env.store.getInvitation(id))!.passwordSetup, true);
});
