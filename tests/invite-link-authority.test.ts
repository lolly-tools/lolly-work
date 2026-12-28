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
