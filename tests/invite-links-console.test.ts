// SPDX-License-Identifier: MPL-2.0
/** The console's "Invite link" card (console/app/invite-links.js) in jsdom. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readConsoleSource } from './console-source.ts';

const { JSDOM } = createRequire(import.meta.url)('jsdom');
const source = readConsoleSource().replace(/^import .*;$/gm, '').replace(/\nboot\(\);\s*$/, '');
const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 5));
const DAY = 86_400_000;

const link = (over: Record<string, unknown> = {}) => ({
  id: 'jl_1', name: 'Design team', url: 'https://team.example/l/team/jl_1.x', groups: ['design'], maxPeople: 25, joined: 12, status: 'live',
  expiresAt: new Date(Date.now() + 5 * DAY).toISOString(), createdAt: '2026-12-01T00:00:00.000Z', createdBy: { name: 'Priya Rao' }, opens: null, ...over,
});

function page(answer: { status?: number; available?: boolean; groups?: string[]; links?: unknown[] }) {
  const dom = new JSDOM('<div id="app"></div><div id="live"></div><div id="tip"></div>', { url: 'https://work.test/admin#/users', runScripts: 'outside-only' });
  const w = dom.window;
  w.matchMedia = () => ({ matches: false });
  w.requestAnimationFrame = (fn: () => void) => setTimeout(fn, 0);
  const copied: string[] = [];
  Object.defineProperty(w.navigator, 'clipboard', { value: { writeText: async (t: string) => { copied.push(t); } } });
  const calls: Array<{ path: string; method: string; body?: any }> = [];
  let links = answer.links ?? [];
  w.fetch = async (path: string, opts: { method?: string; body?: string } = {}) => {
    const method = opts.method ?? 'GET';
    const body = opts.body ? JSON.parse(opts.body) : undefined;
    calls.push({ path, method, body });
    const json = (status: number, data: unknown) => ({ ok: status < 400, status, json: async () => data });
    if (path === '/api/v1/invite-links' && method === 'GET') {
      return answer.status ? json(answer.status, { error: { message: 'no' } }) : json(200, { available: answer.available !== false, groups: answer.groups ?? ['design'], signIns: ['Google', 'GitHub'], links });
    }
    if (path === '/api/v1/invite-links') {
      const made = link({ id: 'jl_2', url: 'https://team.example/l/team/jl_2.x', joined: 0, name: body.name ?? null, maxPeople: body.maxPeople, groups: body.groups });
      links = [made, ...links];
      return json(201, { link: made });
    }
    return json(200, { link: link() });
  };
  w.eval(`${source}\nwindow.card = inviteLinksCard;`);
  return { w, calls, copied, main: w.document.getElementById('app'), card: () => w.card() };
}
const button = (root: any, text: string) => [...root.querySelectorAll('button')].find((b: any) => b.textContent === text) as any;
const submit = (p: ReturnType<typeof page>, form: any) => form.dispatchEvent(new p.w.Event('submit', { cancelable: true }));

test('Create link makes a link, copies the address and lists it', async () => {
  const p = page({});
  const card = await p.card();
  p.main.append(card);
  assert.match(card.textContent, /Send one link to a whole team/);
  submit(p, card.querySelector('.invite-link-new'));
  await pause(); await pause();
  const post = p.calls.find((c) => c.method === 'POST')!;
  assert.equal(post.body.maxPeople, null, 'empty is no limit');
  assert.ok(Math.abs(Date.parse(post.body.expiresAt) - Date.now() - 7 * DAY) < 60_000, 'a week unless changed');
  assert.deepEqual(post.body.groups, []);
  assert.deepEqual(p.copied, ['https://team.example/l/team/jl_2.x']);
  assert.match(card.textContent, /Workspace link/);
  assert.match(card.textContent, /0 people joined/);

  const people = card.querySelector('.invite-link-new input[type=number]');
  people.value = '2.5';
  submit(p, card.querySelector('.invite-link-new'));
  await pause();
  assert.equal(p.calls.filter((c) => c.method === 'POST').length, 1);
  assert.match(card.textContent, /Enter a whole number from 1 to 10,000/);
});

test('an open link shows who joined and can be copied, changed and turned off', async () => {
  const p = page({ links: [link()] });
  const card = await p.card();
  p.main.append(card);
  const row = card.querySelector('.invite-link');
  assert.match(row.textContent, /12 of 25 joined · Ends .* · Adds to design · Made by Priya Rao/);
  button(row, 'Copy link').click();
  await pause();
  assert.deepEqual(p.copied, ['https://team.example/l/team/jl_1.x']);
  button(row, 'Change').click();
  row.querySelector('input[type=number]').value = '40';
  submit(p, row.querySelector('form'));
  await pause();
  assert.deepEqual(p.calls.find((c) => c.method === 'PATCH')?.body, { maxPeople: 40 }, 'an end date nobody changed is not sent');
  await pause();
  const off = button(card, 'Turn off');
  off.click();
  assert.equal(p.calls.filter((c) => c.method === 'DELETE').length, 0, 'the first press asks');
  off.click();
  await pause();
  assert.equal(p.calls.find((c) => c.method === 'DELETE')?.path, '/api/v1/invite-links/jl_1');
});

test('full, paused, ended and tool links say what they are', async () => {
  const p = page({ links: [
    link({ id: 'jl_f', status: 'full', joined: 25 }), link({ id: 'jl_p', status: 'paused', pause: 'inviter' }),
    link({ id: 'jl_t', name: null, opens: { toolId: 'qr-code', name: 'QR Code', guests: true } }), link({ id: 'jl_e', status: 'ended' }), link({ id: 'jl_o', status: 'off', url: null }),
  ] });
  const card = await p.card();
  const row = (id: string) => card.querySelector(`[data-link="${id}"]`);
  assert.match(row('jl_f').textContent, /Full\. Raise the maximum/);
  assert.equal(button(row('jl_f'), 'Copy link'), undefined);
  assert.match(row('jl_p').textContent, /can no longer invite people/);
  assert.match(row('jl_t').textContent, /QR Code link.*Guests welcome/);
  button(row('jl_t'), 'Change').click();
  assert.equal(row('jl_t').querySelector('input[type=date]'), null, 'a guest link ends when it was set to end');
  assert.equal(card.querySelector('.invite-links-past summary').textContent, 'Ended or turned off (2)');
  assert.ok(button(row('jl_e'), 'Reopen'));
  assert.equal(row('jl_o').querySelectorAll('button').length, 0);
});

test('a server without invite links, or a workspace that cannot use them, shows no card', async () => {
  assert.equal(await page({ status: 404 }).card(), null);
  assert.equal(await page({ available: false }).card(), null);
  const card = await page({ available: false, links: [link({ status: 'paused', pause: 'invitations' })] }).card();
  assert.equal(card.querySelector('.invite-link-new'), null, 'links made before are still listed, and can be turned off');
  assert.ok(button(card, 'Turn off'));
});
