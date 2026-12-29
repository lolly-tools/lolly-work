// SPDX-License-Identifier: MPL-2.0
/** `lw invite link` (cli/invite-links.ts): what it sends and what it prints. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { INVITE_LINK_USAGE, runInviteLinks, type InviteLinksCli } from '../cli/invite-links.ts';

const LINK = {
  id: 'jl_one', name: 'Design team', url: 'https://work.example/l/team/jl_one.x', status: 'live', joined: 3, maxPeople: 25,
  expiresAt: '2027-01-06T00:00:00.000Z', groups: ['design'], opens: null,
};
async function run(args: string[], values: InviteLinksCli['values'] = {}, answer: unknown = { link: LINK }) {
  const sent: Array<{ method: string; path: string; body?: any }> = [];
  const lines: string[] = [];
  let failed = '';
  await runInviteLinks(args, {
    values, out: (a) => { if (values.json) lines.push(JSON.stringify(a)); }, log: (l) => lines.push(l),
    call: async (path, o) => { sent.push({ method: o?.method ?? 'GET', path, ...(o?.body !== undefined ? { body: o.body } : {}) }); return answer; },
    fail: (m) => { failed = m; throw new Error('failed'); },
  }).catch((e: Error) => { if (e.message !== 'failed') throw e; });
  return { sent, text: lines.join('\n'), failed };
}

test('create sends the maximum, the end and the groups, and prints the address to share', async () => {
  const r = await run(['create'], { name: 'Design team', max: '25', days: '14', group: ['design, brand'] });
  const { expiresAt, ...rest } = r.sent[0]!.body;
  assert.deepEqual(rest, { name: 'Design team', maxPeople: 25, groups: ['design', 'brand'] });
  assert.ok(Math.abs(Date.parse(expiresAt) - Date.now() - 14 * 86_400_000) < 60_000);
  assert.match(r.text, /jl_one {2}live {2}3 of 25 joined/);
  assert.match(r.text, /https:\/\/work\.example\/l\/team\/jl_one\.x/);
  assert.deepEqual((await run(['create'])).sent, [{ method: 'POST', path: '/api/v1/invite-links', body: {} }], 'the server decides what is left out');
});

test('set changes only what was named, and --max none removes the maximum', async () => {
  assert.deepEqual((await run(['set', 'jl_one'], { max: 'none' })).sent, [{ method: 'PATCH', path: '/api/v1/invite-links/jl_one', body: { maxPeople: null } }]);
  assert.equal((await run(['set', 'jl_one'])).failed, INVITE_LINK_USAGE);
  assert.match((await run(['create'], { max: '2.5' })).failed, /--max takes a whole number/);
});

test('ls leaves out links that ended or were turned off, and off turns one off', async () => {
  const links = [LINK, { ...LINK, id: 'jl_two', status: 'off', url: null }, { ...LINK, id: 'jl_three', status: 'ended' }];
  const open = await run(['ls'], {}, { links });
  assert.match(open.text, /jl_one/);
  assert.doesNotMatch(open.text, /jl_two|jl_three/);
  assert.match((await run([], { all: true }, { links })).text, /jl_two/);
  assert.equal(JSON.parse((await run(['ls'], { json: true }, { links })).text).links.length, 1);
  const off = await run(['off', 'jl_one']);
  assert.deepEqual(off.sent, [{ method: 'DELETE', path: '/api/v1/invite-links/jl_one' }]);
  assert.match(off.text, /people who joined keep their accounts/);
  assert.equal((await run(['off'])).failed, INVITE_LINK_USAGE);
});

test('the real command reaches it', async () => {
  const fake = `data:text/javascript,${encodeURIComponent(`globalThis.fetch = async (u) => Response.json(new URL(u).pathname === '/api/v1/invite-links' ? { links: [${JSON.stringify(LINK)}] } : {})`)}`;
  const { stdout } = await promisify(execFile)(process.execPath, ['--import', fake, fileURLToPath(new URL('../cli/lw.ts', import.meta.url)), 'invite', 'link', 'ls'],
    { env: { ...process.env, LW_BASE: 'http://cli.test', LW_TOKEN: 't' } });
  assert.match(stdout, /jl_one {2}live/);
});
