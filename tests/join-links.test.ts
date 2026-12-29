// SPDX-License-Identifier: MPL-2.0
/**
 * Open invite links (server/src/access/join-links.ts): one address in a group
 * chat that many people create an account through. Over real HTTP with stub
 * Google and GitHub sign-ins (tests/invite-harness.ts).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join as join_ } from 'node:path';
import { joinPageUrl, mintJoinToken, readJoinToken } from '../server/src/access/join-token.ts';
import { redactText } from '../server/src/support/redact.ts';
import { rateLimitSurface } from '../server/src/observability/rate-limit.ts';
import { withFreshPostgres } from './pg-test-schema.ts';
import { GOOGLE, LINK_SECRET, boot, cookieOf, devLogin, jar, openPage, postForm, type Env, onwardOf } from './invite-harness.ts';

const HTML = { accept: 'text/html' };
const DAY = 86_400_000;

interface LinkWire {
  id: string; name: string | null; url: string | null; status: string; pause?: string; joined: number; maxPeople: number | null;
  expiresAt: string; groups: string[]; createdBy: { name: string } | null; opens: { toolId: string; name: string; guests: boolean } | null;
}

async function call(env: Env, method: string, path: string, body?: unknown, session = env.adminSession) {
  const res = await fetch(`${env.base}${path}`, {
    method, headers: { cookie: session, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) as Record<string, any> : {} };
}
async function make(env: Env, body: Record<string, unknown> = {}, session = env.adminSession): Promise<LinkWire> {
  const r = await call(env, 'POST', '/api/v1/invite-links', body, session);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.link as LinkWire;
}
const pathOf = (link: LinkWire): string => new URL(link.url as string).pathname;
const list = async (env: Env): Promise<LinkWire[]> => (await call(env, 'GET', '/api/v1/invite-links')).body.links as LinkWire[];

/** Press a sign-in button on a page and come back from the provider. */
async function finish(env: Env, page: { html: string; form: string }, idp: string, session?: string, meanwhile?: () => Promise<void>) {
  const form = page.html.split('<form').slice(1).find((f) => f.includes(`name="idp" value="${idp}"`)) ?? '';
  const field = (n: string): string => new RegExp(`name="${n}" value="([^"]*)"`).exec(form)?.[1] ?? '';
  const started = await postForm(env.base, '/api/auth/join', { token: field('token'), csrf: field('csrf'), idp }, jar(page.form, session));
  const authorize = await onwardOf(started);
  if (authorize.origin === GOOGLE) env.script.nonce = authorize.searchParams.get('nonce') as string;
  await meanwhile?.();
  return fetch(`${env.base}/api/auth/callback?code=c&state=${authorize.searchParams.get('state')}`, {
    headers: { cookie: jar(cookieOf(started, 'lw_state'), page.form), ...HTML }, redirect: 'manual',
  });
}
async function join(env: Env, path: string, email: string, idp: 'primary' | 'github' = 'primary') {
  if (idp === 'primary') env.script.google = { sub: `g-${email}`, email, email_verified: true, given_name: 'New', family_name: 'Person' };
  return finish(env, await openPage(env.base, path, undefined, HTML), idp);
}

/** The session of an ordinary member, who came in through a link of their own. */
const member = async (env: Env, email: string): Promise<string> => cookieOf(await join(env, pathOf(await make(env)), email), 'lw_session') as string;

test('a token names one link and only this server can make one', () => {
  const token = mintJoinToken('jl_abcdefgh1234', LINK_SECRET);
  assert.equal(readJoinToken(token, [LINK_SECRET]), 'jl_abcdefgh1234');
  assert.equal(readJoinToken(token, ['another']), null);
  assert.equal(readJoinToken(token, ['new', LINK_SECRET]), 'jl_abcdefgh1234', 'the previous key still reads it');
  assert.equal(readJoinToken('jl_abcdefgh1234', [LINK_SECRET]), null, 'an id from a log opens nothing');
  assert.equal(readJoinToken(token.replace('abc', 'abd'), [LINK_SECRET]), null);
});

test('one link brings several people in, stops at its maximum and can be given more room', async () => {
  const env = await boot();
  await env.store.putLocalGroup({ name: 'design', createdAt: new Date().toISOString() });
  const link = await make(env, { name: 'Design team', maxPeople: 2, groups: ['design'] });
  assert.equal(link.status, 'live');
  assert.ok(Math.abs(Date.parse(link.expiresAt) - Date.now() - 7 * DAY) < 60_000, 'a link always ends, in 7 days unless set');

  const page = await openPage(env.base, pathOf(link), undefined, HTML);
  assert.equal(page.res.status, 200);
  assert.match(page.html, /Andy Fitz invited you to lolly\.ing/);
  assert.match(page.html, /Continue with Google/);
  assert.match(page.html, /Continue with GitHub/);
  assert.doesNotMatch(page.html, /design|Design team|andy@admin/, 'the page says nothing about groups, names or addresses');
  assert.equal((await list(env))[0]!.joined, 0, 'opening the page takes no place');

  const first = await join(env, pathOf(link), 'ana@one.example');
  assert.equal(first.status, 302, await first.clone().text());
  assert.ok(cookieOf(first, 'lw_session'), 'signed in at once');
  const ana = (await env.store.findUsersByEmail('ana@one.example'))[0]!;
  assert.deepEqual(ana.localGroups, ['design']);
  assert.equal(ana.role, 'member');

  env.script.github = { id: 7, login: 'bo', emails: [{ email: 'bo@two.example', primary: true, verified: true }] };
  assert.equal((await join(env, pathOf(link), '', 'github')).status, 302);
  assert.equal((await list(env))[0]!.status, 'full');

  const late = await openPage(env.base, pathOf(link), undefined, HTML);
  assert.equal(late.res.status, 409);
  assert.match(late.html, /This invite link is full/);

  const more = await call(env, 'PATCH', `/api/v1/invite-links/${link.id}`, { maxPeople: 3 });
  assert.equal(more.body.link.url, link.url, 'the address in the chat keeps working');
  assert.equal((await join(env, pathOf(link), 'cy@three.example')).status, 302);
  const made = (await call(env, 'GET', '/api/v1/invitations')).body.invitations as Array<{ email: string; createdVia: string; joinLinkId?: string; status: string }>;
  assert.deepEqual(made.map((i) => [i.createdVia, i.joinLinkId, i.status]), Array(3).fill(['link', link.id, 'accepted']));
});

test('two people cannot take the last place', async () => {
  const env = await boot();
  const link = await make(env, { maxPeople: 1 });
  const at = new Date().toISOString();
  const got = await Promise.all(['a', 'b', 'c'].map((n) => env.store.claimJoinLink(link.id, { invitationId: `inv_${n}`, email: `${n}@x.example`, at, until: link.expiresAt })));
  assert.equal(got.filter((g) => g.ok).length, 1);
});

test('someone who comes back signs in as before and takes no second place', async () => {
  const env = await boot();
  const link = await make(env, { maxPeople: 5 });
  await join(env, pathOf(link), 'ana@one.example');
  const again = await join(env, pathOf(link), 'ana@one.example');
  assert.equal(again.status, 302);
  assert.equal((await list(env))[0]!.joined, 1);
  const session = cookieOf(again, 'lw_session') as string;
  const page = await openPage(env.base, pathOf(link), session, HTML);
  assert.match(page.html, /You are already in lolly\.ing/);
});

test('a link that ended or was turned off lets nobody in, even part way through', async () => {
  const env = await boot();
  const link = await make(env);
  env.script.google = { sub: 'g-dee', email: 'dee@x.example', email_verified: true };
  const open = await openPage(env.base, pathOf(link), undefined, HTML);
  assert.equal((await call(env, 'DELETE', `/api/v1/invite-links/${link.id}`)).status, 204);
  const dead = await openPage(env.base, pathOf(link), undefined, HTML);
  assert.equal(dead.res.status, 410);
  assert.match(dead.html, /no longer works/);
  const pressed = await postForm(env.base, '/api/auth/join', { token: pathOf(link).split('/').pop() as string, csrf: open.csrf, idp: 'primary' }, open.form);
  assert.equal(pressed.status, 410, 'a page drawn before starts nothing now');

  const second = await make(env);
  const page = await openPage(env.base, pathOf(second), undefined, HTML);
  const form = await postForm(env.base, '/api/auth/join', { token: pathOf(second).split('/').pop() as string, csrf: page.csrf, idp: 'primary' }, page.form);
  const authorize = await onwardOf(form);
  env.script.nonce = authorize.searchParams.get('nonce') as string;
  await env.store.updateJoinLink(second.id, { expiresAt: new Date(Date.now() - 1000).toISOString() });
  const back = await fetch(`${env.base}/api/auth/callback?code=c&state=${authorize.searchParams.get('state')}`, { headers: { cookie: cookieOf(form, 'lw_state') as string, ...HTML }, redirect: 'manual' });
  assert.equal(back.status, 403);
  const html = await back.text();
  assert.match(html, /This invite link has ended/);
  assert.match(html, /Ask to join/, 'the person can still ask');
  assert.equal((await env.store.findUsersByEmail('dee@x.example')).length, 0, 'nothing is written about someone refused');
});

test('an address that is not verified, not at an allowed domain or held by an account does not join', async () => {
  const env = await boot({ policy: { invites: { domains: ['work.example'] } } });
  const link = await make(env);
  const page = await openPage(env.base, pathOf(link), undefined, HTML);
  assert.match(page.html, /Use your work account/);
  assert.doesNotMatch(page.html, /work\.example/, 'the list of domains is not shown to a stranger');
  const personal = await join(env, pathOf(link), 'eve@home.example');
  assert.equal(personal.status, 403);
  assert.match(await personal.text(), /does not take new people with an address at home\.example/);
  env.script.google = { sub: 'g-un', email: 'un@work.example', email_verified: false };
  assert.equal((await finish(env, page, 'primary')).status, 403);
  assert.equal((await list(env))[0]!.joined, 0);

  // A second GitHub address does not borrow the domain (iam/admission.ts); the
  // sign-in's own address does.
  env.script.github = { id: 9, login: 'fay', emails: [{ email: 'fay@home.example', primary: true, verified: true }, { email: 'fay@work.example', primary: false, verified: true }] };
  assert.equal((await join(env, pathOf(link), '', 'github')).status, 403);
  assert.equal((await env.store.listInvitations()).length, 0);
  env.script.github = { id: 10, login: 'flo', emails: [{ email: 'flo@work.example', primary: true, verified: true }, { email: 'flo@home.example', primary: false, verified: true }] };
  assert.equal((await join(env, pathOf(link), '', 'github')).status, 302);
  assert.equal((await env.store.listInvitations())[0]!.email, 'flo@work.example');
});

test('someone whose access ended cannot walk back in through a link', async () => {
  const env = await boot();
  const link = await make(env);
  await join(env, pathOf(link), 'gus@x.example');
  const inv = (await env.store.listInvitations())[0]!;
  await call(env, 'DELETE', `/api/v1/invitations/${inv.id}`);
  const back = await join(env, pathOf(link), 'gus@x.example');
  assert.equal(back.status, 403);
  assert.match(await back.text(), /This account has no access now/);
  const user = (await env.store.findUsersByEmail('gus@x.example'))[0]!;
  await env.store.setUserDisabled(user.id, new Date().toISOString());
  assert.equal((await join(env, pathOf(link), 'gus@x.example')).status, 403);
  assert.equal((await list(env))[0]!.joined, 1);
});

test('someone removed does not come back as a second account through the address they were invited at', async () => {
  const env = await boot();
  const link = await make(env);
  const at = new Date().toISOString();
  // Invited at work, joined with a GitHub account whose own address is another one.
  const fay = await env.store.upsertUserBySub({ sub: 'github:9', email: 'fay@home.example', groups: [], role: 'member' });
  await env.store.createInvitation({ id: 'inv_fay', email: 'fay@work.example', groups: [], invitedBy: `user:${env.admin.id}`, createdAt: at });
  await env.store.acceptInvitation('inv_fay', fay.id, at);
  await env.store.setUserDisabled(fay.id, at);
  assert.equal((await join(env, pathOf(link), 'fay@work.example')).status, 403, 'disabled');
  await call(env, 'DELETE', '/api/v1/invitations/inv_fay');
  const back = await join(env, pathOf(link), 'fay@work.example');
  assert.equal(back.status, 403, 'disabled, and the invitation revoked');
  assert.match(await back.text(), /This account has no access now/);
  assert.equal((await env.store.findUsersByEmail('fay@work.example')).length, 0);
  assert.equal((await list(env))[0]!.joined, 0);
});

test('disabling a duplicate account leaves the account the person kept', async () => {
  const env = await boot();
  const at = new Date().toISOString();
  await env.store.createInvitation({ id: 'inv_gil', email: 'gil@work.example', groups: [], invitedBy: `user:${env.admin.id}`, createdAt: at });
  const session = (path: string) => join(env, path, 'gil@work.example');
  const link = await make(env);
  assert.equal((await session(pathOf(link))).status, 302, 'signs in on the invitation');
  // The invitation had been accepted by a second account of theirs, now disabled.
  const other = await env.store.upsertUserBySub({ sub: 'github:11', email: 'gil@home.example', groups: [], role: 'member' });
  await env.store.revokeInvitation('inv_gil', at);
  await env.store.createInvitation({ id: 'inv_gil2', email: 'gil@work.example', groups: [], invitedBy: `user:${env.admin.id}`, createdAt: at });
  await env.store.acceptInvitation('inv_gil2', other.id, at);
  await env.store.setUserDisabled(other.id, at);
  assert.equal((await session(pathOf(link))).status, 302);
});

test('a new person gets the link’s groups when the database clock is behind', async () => {
  const env = await boot();
  await env.store.putLocalGroup({ name: 'design', createdAt: new Date().toISOString() });
  const link = await make(env, { groups: ['design'] });
  const claim = env.store.claimJoinLink.bind(env.store);
  env.store.claimJoinLink = (id, p) => claim(id, { ...p, at: new Date(Date.parse(p.at) + 5000).toISOString() });
  assert.equal((await join(env, pathOf(link), 'lea@x.example')).status, 302);
  assert.deepEqual((await env.store.findUsersByEmail('lea@x.example'))[0]!.localGroups, ['design']);
});

test('erasing an account keeps the place it took, and the person may join again', async () => {
  const env = await boot();
  const link = await make(env, { maxPeople: 2 });
  await join(env, pathOf(link), 'hal@x.example');
  const hal = (await env.store.findUsersByEmail('hal@x.example'))[0]!;
  assert.equal((await env.store.eraseUserAccount(hal.id)).status, 'erased');
  assert.equal((await env.store.listInvitations()).length, 0, 'the address is gone from the invitations too');
  assert.equal((await list(env))[0]!.joined, 1);
  assert.equal((await join(env, pathOf(link), 'hal@x.example')).status, 302);
  assert.equal((await list(env))[0]!.joined, 2);
});

test('an address an account has proved is held, also when the account signs in with another one', async () => {
  const env = await boot();
  const link = await make(env);
  const at = new Date().toISOString();
  const ivy = await env.store.upsertUserBySub({ sub: 'ivy', email: 'ivy@home.example', groups: [], role: 'member' });
  await env.store.linkIdentity({ identitySub: 'ivy-2', idp: 'saml', userId: ivy.id, email: 'ivy@x.example', emailVerified: true, groups: [], linkedAt: at });
  await env.store.setUserDisabled(ivy.id, at);
  assert.equal((await join(env, pathOf(link), 'ivy@x.example')).status, 403);
  assert.equal((await env.store.findUsersByEmail('ivy@x.example')).length, 0, 'no second account');
  assert.equal((await list(env))[0]!.joined, 0);
});

test('someone on a partner programme’s list is sent to ask, not made an ordinary member', async () => {
  const env = await boot();
  const link = await make(env);
  const at = new Date().toISOString();
  await env.store.putMembership({ programmeId: 'agency', email: 'jan@x.example', addedAt: at, addedBy: env.admin.id });
  assert.equal((await join(env, pathOf(link), 'jan@x.example')).status, 403);
  // Invited to a programme by hand, which writes no membership, and revoked since.
  await env.store.createInvitation({ id: 'inv_pat', email: 'pat@x.example', groups: ['programme-agency'], invitedBy: `user:${env.admin.id}`, createdAt: at });
  await env.store.revokeInvitation('inv_pat', at);
  assert.equal((await join(env, pathOf(link), 'pat@x.example')).status, 403);
  assert.equal((await list(env))[0]!.joined, 0);
});

test('a link that ends while a sign-in is being written down still lets that person in', async () => {
  const env = await boot();
  const link = await make(env);
  const soon = new Date(Date.now() + 5000).toISOString();
  await env.store.updateJoinLink(link.id, { expiresAt: soon });
  assert.equal((await join(env, pathOf(link), 'kai@x.example')).status, 302);
  const inv = (await env.store.listInvitations())[0]!;
  assert.ok(inv.acceptedAt);
  assert.ok(Date.parse(inv.expiresAt as string) > Date.parse(soon) + DAY / 48, 'their invitation outlasts the link');
});

test('offboarding the person who made a link turns the link off for good', async () => {
  const env = await boot();
  const priya = await devLogin(env.base, 'priya@admin.example');
  await make(env, {}, priya);
  const id = (await env.store.findUsersByEmail('priya@admin.example'))[0]!.id;
  const done = await env.store.offboardUser(id, env.admin.id, new Date().toISOString(), 1000);
  assert.deepEqual([done.status, done.status === 'disabled' && done.linksRevoked], ['disabled', 1]);
  await env.store.setUserDisabled(id, null);
  assert.equal((await list(env))[0]!.status, 'off');
});

test('where only owners invite, an admin can turn a link off and cannot make one larger or longer', async () => {
  const env = await boot({ policy: { invites: { allow: 'owners' } } });
  const link = await make(env, { maxPeople: 2 }, await devLogin(env.base, 'owner@admin.example'));
  const change = await call(env, 'PATCH', `/api/v1/invite-links/${link.id}`, { maxPeople: null });
  assert.deepEqual([change.status, change.body.error?.code], [403, 'INVITES_NOT_ALLOWED']);
  assert.equal((await list(env))[0]!.maxPeople, 2);
  assert.equal((await call(env, 'DELETE', `/api/v1/invite-links/${link.id}`)).status, 204);
});

test('changing a link asks for the same rights over its groups as making one', async () => {
  const env = await boot();
  await env.store.putLocalGroup({ name: 'design', createdAt: new Date().toISOString() });
  const link = await make(env, { groups: ['design'], maxPeople: 1 });
  const open = await make(env, { maxPeople: 1 });
  // May invite, and may not decide who is in a group.
  const kim = await member(env, 'kim@member.example');
  const id = (await env.store.findUsersByEmail('kim@member.example'))[0]!.id;
  await env.store.putGrant({ principal: `user:${id}`, action: 'user.invite', resource: '*', effect: 'allow' });
  assert.equal((await call(env, 'POST', '/api/v1/invite-links', { groups: ['design'] }, kim)).status, 403);
  assert.equal((await call(env, 'PATCH', `/api/v1/invite-links/${link.id}`, { maxPeople: null }, kim)).status, 403);
  assert.equal((await env.store.getJoinLink(link.id))?.maxPeople, 1);
  assert.equal((await call(env, 'PATCH', `/api/v1/invite-links/${open.id}`, { maxPeople: 5 }, kim)).status, 200);
});

test('where every member may invite, their links stay within the workspace’s limit', async () => {
  const env = await boot({ policy: { invites: { allow: 'members', maxTtlHours: 48 } } });
  const mia = await member(env, 'mia@member.example');
  const days = (n: number) => ({ expiresAt: new Date(Date.now() + n * DAY).toISOString() });
  const long = await call(env, 'POST', '/api/v1/invite-links', days(7), mia);
  assert.deepEqual([long.status, long.body.error?.code], [403, 'LINK_TOO_LONG']);
  const link = await make(env, {}, mia);
  assert.ok(Math.abs(Date.parse(link.expiresAt) - Date.now() - 2 * DAY) < 60_000, 'with no end set, the limit is the end');
  assert.equal((await call(env, 'PATCH', `/api/v1/invite-links/${link.id}`, days(3), mia)).status, 403);
  assert.equal((await call(env, 'PATCH', `/api/v1/invite-links/${link.id}`, days(1), mia)).status, 200);
  assert.equal((await call(env, 'GET', '/api/v1/org-config', undefined, mia)).body.invites.linkMaxHours, 48);
  await make(env, days(90)); // an admin sets the end, as in the console
  assert.equal((await call(env, 'GET', '/api/v1/org-config')).body.invites.linkMaxHours, 366 * 24);
});

test('a link stops when the person who made it may no longer invite people', async () => {
  const env = await boot();
  const priya = await devLogin(env.base, 'priya@admin.example');
  const link = await make(env, {}, priya);
  const id = (await env.store.findUsersByEmail('priya@admin.example'))[0]!.id;
  await env.store.setUserDisabled(id, new Date().toISOString());
  const row = (await list(env))[0]!;
  assert.deepEqual([row.status, row.pause], ['paused', 'inviter']);
  const page = await openPage(env.base, pathOf(link), undefined, HTML);
  assert.equal(page.res.status, 410);
  assert.doesNotMatch(page.html, /Priya/);
});

test('a link gives no group above author, no group with wider rights and no partner group', async () => {
  const env = await boot();
  const at = new Date().toISOString();
  for (const name of ['design', 'approver', 'senders', 'author']) await env.store.putLocalGroup({ name, createdAt: at });
  await env.store.putGrant({ principal: 'group:senders', action: 'message.send', resource: '*', effect: 'allow' });
  const owner = await devLogin(env.base, 'owner@admin.example');
  assert.deepEqual((await call(env, 'GET', '/api/v1/invite-links', undefined, owner)).body.groups.sort(), ['author', 'design']);
  for (const g of ['approver', 'senders', 'owner']) {
    const r = await call(env, 'POST', '/api/v1/invite-links', { groups: [g] }, owner);
    assert.ok(r.status === 403 || r.status === 400, `${g}: ${r.status}`);
  }
  // A group that gains a wider right later stops the links that give it.
  await make(env, { groups: ['design'] });
  await env.store.putGrant({ principal: 'group:design', action: 'message.send', resource: '*', effect: 'allow' });
  assert.equal((await list(env))[0]!.pause, 'groups');
});

test('only people who may invite make links, and they change only what they may', async () => {
  const env = await boot();
  const link = await make(env);
  const joined = cookieOf(await join(env, pathOf(link), 'hal@x.example'), 'lw_session') as string;
  assert.equal((await call(env, 'POST', '/api/v1/invite-links', {}, joined)).status, 403);
  assert.equal((await call(env, 'GET', '/api/v1/invite-links', undefined, joined)).status === 200, true);
  assert.deepEqual((await call(env, 'GET', '/api/v1/invite-links', undefined, joined)).body.links, [], 'a member sees no one else’s links');
  assert.equal((await call(env, 'DELETE', `/api/v1/invite-links/${link.id}`, undefined, joined)).status, 404);
  assert.equal((await call(env, 'POST', '/api/v1/invite-links', {}, '')).status, 401);
  for (const bad of [{ maxPeople: 0 }, { maxPeople: 1.5 }, { maxPeople: 10_001 }, { expiresAt: 'soon' }, { expiresAt: new Date(Date.now() - DAY).toISOString() },
    { expiresAt: new Date(Date.now() + 400 * DAY).toISOString() }, { name: 'x'.repeat(81) }, { groups: 'design' }]) {
    assert.equal((await call(env, 'POST', '/api/v1/invite-links', bad)).status, 400, JSON.stringify(bad));
    if (!('groups' in bad)) assert.equal((await call(env, 'PATCH', `/api/v1/invite-links/${link.id}`, bad)).status, 400, JSON.stringify(bad));
  }
});

test('an instance with no sign-in that proves an address, or with invitations off, offers no links', async () => {
  const off = await boot({ idp: { admission: { invitations: false } } });
  assert.equal((await call(off, 'POST', '/api/v1/invite-links', {})).status, 403);
  assert.equal((await call(off, 'GET', '/api/v1/org-config')).body.invites.links, false);
  const on = await boot();
  assert.equal((await call(on, 'GET', '/api/v1/org-config')).body.invites.links, true);
  assert.equal((await call(on, 'GET', '/api/v1/invite-links')).body.available, true);
});

test('a link shared from a tool opens that tool with its settings once the person is in', async () => {
  const pack = await mkdtemp(join_(tmpdir(), 'lw-join-'));
  await mkdir(join_(pack, 'catalog', 'assets'), { recursive: true });
  await mkdir(join_(pack, 'tools', 'qr-code'), { recursive: true });
  await writeFile(join_(pack, 'catalog', 'assets', 'index.json'), JSON.stringify({ version: 1, assets: [] }));
  await writeFile(join_(pack, 'tools', 'qr-code', 'tool.json'), JSON.stringify({ id: 'qr-code', name: 'QR Code' }));
  const env = await boot({ instance: { pack }, policy: { guestLinks: { enabled: false, maxTtlHours: 168, defaultTtlHours: 72 } } });
  const link = await make(env, { opens: { toolId: 'qr-code', params: { url: 'https://a.example/?x=1&y=2' } }, maxPeople: 1 });
  assert.deepEqual(link.opens, { toolId: 'qr-code', name: 'QR Code', guests: false });
  const page0 = await openPage(env.base, pathOf(link), undefined, HTML);
  assert.match(page0.html, /Andy Fitz invited you to QR Code/);
  assert.match(page0.html, /Create an account to open QR Code\./);
  const back = await join(env, pathOf(link), 'ivy@x.example');
  assert.equal(back.headers.get('location'), pathOf(link));
  const session = cookieOf(back, 'lw_session') as string;
  const on = await fetch(`${env.base}${pathOf(link)}`, { headers: { cookie: session, ...HTML }, redirect: 'manual' });
  assert.equal(on.status, 303, 'the link is full now, and the person who took the last place still gets in');
  assert.equal(on.headers.get('location'), `/#/tool/qr-code?${new URLSearchParams({ url: 'https://a.example/?x=1&y=2' })}`);

  // A long address would not fit in a response header behind a proxy.
  const long = await make(env, { opens: { toolId: 'design', params: { z: 'a'.repeat(5000) } } });
  const page = await openPage(env.base, pathOf(long), session, HTML);
  assert.equal(page.res.status, 200);
  assert.match(page.html, /http-equiv="refresh"/);
  assert.equal((await call(env, 'POST', '/api/v1/invite-links', { opens: { toolId: 'design', params: { z: 'a'.repeat(70_000) } } })).status, 400);

  await env.store.putLocalGroup({ name: 'leads', createdAt: new Date().toISOString() });
  await env.store.putOverlay({ toolId: 'chart', version: 1, visibility: { groups: ['leads', 'admin'] } });
  const kept = await call(env, 'POST', '/api/v1/invite-links', { opens: { toolId: 'chart' } });
  assert.equal(kept.status, 409, 'a tool new people could not open is not shared this way');
  assert.equal(kept.body.error.code, 'TOOL_NOT_FOR_NEW_PEOPLE');
  assert.equal((await call(env, 'POST', '/api/v1/invite-links', { opens: { toolId: 'chart' }, groups: ['leads'] })).status, 201, 'unless the link gives a group that may use it');
});

test('a guest link can let visitors create an account as well', async () => {
  const env = await boot();
  const mint = async (body: Record<string, unknown>) => call(env, 'POST', '/api/v1/links', { kind: 'guest-edit', target: { toolId: 'qr-code', params: { url: 'https://a.example' } }, ...body });
  const plain = await mint({});
  assert.doesNotMatch((await openPage(env.base, new URL(plain.body.url).pathname + new URL(plain.body.url).search, undefined, HTML)).html, /Continue with/);

  const made = await mint({ accounts: { maxPeople: 3 } });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const u = new URL(made.body.url), path = u.pathname + u.search;
  const page = await openPage(env.base, path, undefined, HTML);
  assert.match(page.html, /Continue with Google/);
  assert.match(page.html, /Join as a guest/);
  const row = (await list(env))[0]!;
  assert.deepEqual([row.url, row.opens?.guests, row.maxPeople], [made.body.url, true, 3]);

  env.script.google = { sub: 'g-jo', email: 'jo@x.example', email_verified: true };
  const back = await finish(env, page, 'primary');
  assert.equal(back.headers.get('location'), path);
  const on = await fetch(`${env.base}${path}`, { headers: { cookie: cookieOf(back, 'lw_session') as string, ...HTML }, redirect: 'manual' });
  assert.match(on.headers.get('location') as string, /^\/#\/tool\/qr-code\?url=/);
  assert.equal((await list(env))[0]!.joined, 1);

  // Joining as a guest is as before, and takes no place.
  const guest = await postForm(env.base, path, { name: 'Kit' }, page.form);
  assert.equal(guest.status, 303);
  assert.equal((await list(env))[0]!.joined, 1);

  // Only a guest link to a tool has a page that can offer an account.
  for (const [kind, target] of [
    ['guest-edit', { sessionId: 'ses_1' }], ['guest-edit', { toolId: 'qr-code', sessionId: 'ses_1' }], ['share', { toolId: 'qr-code' }],
    ['share', { assetId: 'suse/logo' }], ['download', { collectionId: 'col_1' }],
  ] as const) {
    const no = await call(env, 'POST', '/api/v1/links', { kind, target, accounts: true });
    assert.deepEqual([no.status, no.body.error.field], [400, 'accounts'], JSON.stringify([kind, target, no.body]));
  }

  // Ending the guest link ends the accounts with it.
  assert.equal((await call(env, 'POST', `/api/v1/links/${made.body.id}/revoke`)).status, 200);
  assert.equal((await list(env))[0]!.status, 'off');
  assert.equal((await mint({ accounts: true, kind: 'share' })).status, 400);
  assert.equal((await mint({ target: { toolId: 'qr-code', joinLinkId: row.id } })).status, 201);
  assert.equal((await list(env)).length, 1, 'a link id in the request is not taken');
});

test('a guest link with a password asks for the password before it offers an account', async () => {
  const env = await boot();
  const made = await call(env, 'POST', '/api/v1/links', { kind: 'guest-edit', target: { toolId: 'qr-code' }, password: 'open sesame', accounts: true });
  const u = new URL(made.body.url), path = u.pathname + u.search;
  const locked = await openPage(env.base, path, undefined, HTML);
  assert.equal(locked.res.status, 401);
  assert.doesNotMatch(locked.html, /Continue with|name="token"/);
  assert.equal((await postForm(env.base, path, { password: 'wrong' }, '')).status, 401);
  const ok = await postForm(env.base, path, { password: 'open sesame' }, '');
  assert.equal(ok.status, 303);
  const access = ok.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  const page = await openPage(env.base, path, access, HTML);
  assert.match(page.html, /Continue with Google/);
  assert.match(page.html, /Join as a guest/);
  assert.doesNotMatch(page.html, /type="password"/);
});

test('a team that opens one link together shares the larger allowance', () => {
  assert.equal(rateLimitSurface('POST', '/api/auth/join'), 'link');
  assert.equal(rateLimitSurface('GET', '/l/team/x'), 'link');
  assert.equal(rateLimitSurface('GET', '/api/auth/callback'), 'auth');
  });

const PG_URL = process.env.LW_TEST_DATABASE_URL;
test('a network that opens too many links gets a page that says to wait, and a sign-in can still finish', async () => {
  const env = await boot({ rateLimit: { enabled: true, auth: { capacity: 1000, refillPerSec: 100 }, link: { capacity: 3, refillPerSec: 0.001 } } });
  const path = pathOf(await make(env));
  const page = await openPage(env.base, path, undefined, HTML);
  env.script.google = { sub: 'g-ida', email: 'ida@x.example', email_verified: true };
  const callback = await finish(env, page, 'primary', undefined, async () => {
    await openPage(env.base, path, undefined, HTML);
    const busy = await openPage(env.base, path, undefined, HTML);
    assert.equal(busy.res.status, 429);
    assert.ok(Number(busy.res.headers.get('retry-after')) >= 1);
    assert.match(busy.html, /One moment/);
    assert.match(busy.html, new RegExp(`href="${path.replaceAll('.', '\\.')}"`), 'trying again opens the same link');
  });
  assert.equal(callback.status, 429, 'the way back counts against the link allowance');
  assert.match(await callback.text(), /href="\/api\/auth\/callback\?code=c&amp;state=/, 'and can be opened again, because it was not used');
  const api = await fetch(`${env.base}${path}`);
  assert.equal(((await api.json()) as { error: { code: string } }).error.code, 'RATE_LIMITED', 'a program reads JSON as before');
});

test('Postgres: people who arrive together never take more places than the link has', { skip: PG_URL ? false : 'LW_TEST_DATABASE_URL is not set' }, async () => {
  await withFreshPostgres(PG_URL as string, async (store) => {
    const at = new Date().toISOString();
    const later = new Date(Date.now() + DAY).toISOString();
    const link = await store.createJoinLink({
      id: 'jl_pgpgpgpgpg12', name: 'Team', groups: ['design'], maxPeople: 3, expiresAt: later, createdAt: at, createdBy: 'user:u1',
      opens: { toolId: 'qr-code', params: { url: 'https://a.example' } },
    });
    assert.deepEqual((await store.getJoinLink(link.id))?.opens, { toolId: 'qr-code', params: { url: 'https://a.example' } });
    const claim = (n: string) => store.claimJoinLink(link.id, { invitationId: `inv_${n}`, email: `${n}@x.example`, at, until: later });
    const got = await Promise.all(['a', 'b', 'c', 'd', 'e', 'f'].map(claim));
    assert.equal(got.filter((g) => g.ok).length, 3);
    assert.deepEqual(got.filter((g) => !g.ok).map((g) => (g.ok ? '' : g.reason)), ['full', 'full', 'full']);
    assert.equal((await store.getJoinLink(link.id))?.joined, 3);
    const rows = await store.listInvitations();
    assert.equal(rows.length, 3);
    assert.deepEqual([rows[0]!.createdVia, rows[0]!.joinLinkId, rows[0]!.groups], ['link', link.id, ['design']]);
    const more = await store.updateJoinLink(link.id, { maxPeople: null, name: null });
    assert.deepEqual([more?.maxPeople, more?.name], [undefined, undefined]);
    const again = await claim(rows[0]!.email.slice(0, 1));
    assert.deepEqual(again.ok ? null : again.reason, 'invited', 'the same address takes one place');
    assert.equal((await claim('g')).ok, true);
    assert.ok(await store.revokeJoinLink(link.id, at));
    const off = await claim('h');
    assert.equal(off.ok ? null : off.reason, 'gone');
    assert.equal((await store.listJoinLinks()).length, 1);
    const lou = await store.upsertUserBySub({ sub: 'lou', email: 'lou@x.example', groups: [], role: 'member' });
    await store.createJoinLink({ id: 'jl_loulouloulou', groups: [], expiresAt: later, createdAt: at, createdBy: `user:${lou.id}` });
    const left = await store.offboardUser(lou.id, 'admin', at, 1000);
    assert.equal(left.status === 'disabled' && left.linksRevoked, 1);
    assert.ok((await store.getJoinLink('jl_loulouloulou'))?.revokedAt);
    assert.deepEqual((await store.invitationsEverFor(['A@x.example', 'nobody@x.example'])).map((i) => i.email), ['a@x.example']);
  });
});

test('Postgres: offboarding someone while people join through their link never deadlocks', { skip: PG_URL ? false : 'LW_TEST_DATABASE_URL is not set' }, async () => {
  await withFreshPostgres(PG_URL as string, async (store) => {
    const at = new Date().toISOString();
    const later = new Date(Date.now() + DAY).toISOString();
    for (let round = 0; round < 12; round++) {
      const max = await store.upsertUserBySub({ sub: `max-${round}`, email: `max-${round}@x.example`, groups: [], role: 'member' });
      const id = `jl_deadlock${String(round).padStart(4, '0')}`;
      await store.createJoinLink({ id, groups: [], expiresAt: later, createdAt: at, createdBy: `user:${max.id}` });
      const joins = Array.from({ length: 8 }, (_, n) => store.claimJoinLink(id, { invitationId: `inv_${round}_${n}`, email: `p${round}-${n}@x.example`, at, until: later }));
      const [left] = await Promise.all([store.offboardUser(max.id, 'admin', at, 1000), ...joins]);
      assert.equal(left.status, 'disabled');
    }
  });
});

test('a support report does not carry an invite link', () => {
  const url = joinPageUrl('https://team.example', mintJoinToken('jl_abcdefgh1234', LINK_SECRET));
  const path = new URL(url).pathname;
  for (const text of [`It fails at ${url} for me`, `Try ${path} please`, `The token is ${path.split('/').pop()}`,
    `https://team.example/api/auth/login?returnTo=${encodeURIComponent(path)}`, `/api/auth/login?returnTo=${encodeURIComponent(path)}`]) {
    assert.doesNotMatch(redactText(text), /jl_abcdefgh1234/, text);
  }
});
