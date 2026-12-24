// SPDX-License-Identifier: MPL-2.0
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseConfig } from '../server/src/config/instance.ts';
import { createMemoryStore } from '../server/src/store/memory.ts';
import { buildApp } from '../server/src/api/app.ts';
import { normalizeOverlay, resolveInputAccess, type ToolOverlay } from '../server/src/policy/overlay.ts';
import { readConsoleSource } from './console-source.ts';

const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom');
const { createToolPolicyEditor } = require('../console/tool-policy-editor.js');
const consoleSource = readConsoleSource()
  .replace(/^import .*;$/gm, '').replace(/\nboot\(\);\s*$/, '');
const pause = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Use the console's real DOM/label helpers and router without booting a session. */
function page(overlay: object = {}, api?: (path: string, options: any) => Promise<unknown>, inputs: Array<{ id: string; label: string; type?: string; default?: unknown }> = [{ id: 'title', label: 'Title', default: 'Hello' }]) {
  const dom = new JSDOM('<div id="app"></div><div id="live"></div><div id="tip"></div>', {
    url: 'https://work.example/admin#/tools', runScripts: 'outside-only',
  });
  const w = dom.window;
  w.createToolPolicyEditor = createToolPolicyEditor;
  w.matchMedia = () => ({ matches: false });
  w.requestAnimationFrame = (callback: () => void) => callback();
  w.HTMLElement.prototype.scrollIntoView = () => {};
  w.eval(consoleSource + `
    window.testConsole = { el, field, route, renderToolPolicyEditor,
      configure() { session = { user: { role: 'admin' } }; renderedRouteHash = '#/tools';
        VIEWS.projects.render = async (main) => main.append(el('h1', {}, 'Projects'));
      }
    };
  `);
  const calls: Array<{ path: string; body: any }> = [];
  let pending: Promise<unknown> | undefined;
  const pendingSave = () => pending;
  let saved = 0;
  let closed = 0;
  const tool = { id: 'card', name: 'Card', inputs, overlay };
  const editor = createToolPolicyEditor(tool, {
    el: w.testConsole.el, field: w.testConsole.field,
    api: (path: string, options: any) => {
      calls.push({ path, body: options.body }); pending = Promise.resolve(api?.(path, options)); return pending;
    },
    onSaved: () => { saved++; }, onClose: () => { closed++; },
  });
  w.document.getElementById('app').append(editor.element);
  return { dom, w, tool, editor, calls, counts: () => ({ saved, closed }),
    find: (selector: string) => editor.element.querySelector(selector),
    input(selector: string, value: string) {
      const control = editor.element.querySelector(selector);
      assert.ok(control, selector);
      control.value = value;
      control.dispatchEvent(new w.Event('input', { bubbles: true }));
    },
    async save() {
      pending = undefined; editor.element.querySelector('[data-action="save"]').click();
      await pendingSave()?.catch(() => {}); await pause();
    },
    cleanup() { editor.dispose(); dom.window.close(); },
  };
}

test('unchanged saves preserve supported fields and original value types through normalization', async () => {
  const inputAccess: ToolOverlay['inputAccess'] = {};
  const values = ['42', '', { nested: ['blue, green', 42] }, [1, '2'], null, false, 0];
  values.forEach((value, index) => { inputAccess[`value-${index}`] = [{ groups: ['*'], level: 'locked', value }]; });
  inputAccess.title = [{ groups: ['brand'], level: 'choice', allow: ['blue, green', '42', 42, '', { x: 1 }, [2]] },
    { groups: ['*'], level: 'locked' }];
  const original: ToolOverlay = { toolId: 'card', version: 7, name: 'Brand rules', inputAccess,
    visibility: { groups: ['brand', 'marketing'] }, enforce: { formats: ['svg'], watermark: 'always' },
    defaults: { title: 'Default', metadata: { x: 1 } } };
  const p = page(original);
  try {
    assert.equal(p.editor.isDirty(), false);
    await p.save();
    assert.equal(p.calls.length, 1);
    assert.equal(p.calls[0]?.path, '/api/v1/policy/overlays/card');
    assert.deepEqual(normalizeOverlay('card', p.calls[0]?.body, 7), { ...original, version: 8 });
    assert.deepEqual(p.tool.overlay, original, 'the form never mutates the loaded overlay');
    assert.equal(p.editor.isDirty(), false);
    assert.equal(p.counts().saved, 1);
  } finally { p.cleanup(); }
});

test('starting values and the credential rule are edited, typed and saved as group rules', async () => {
  const original: ToolOverlay = { toolId: 'card', version: 3, enforce: { c2pa: 'org-identity' },
    defaults: [{ groups: ['*'], values: { title: 'Hello', count: 4 } }, { groups: ['brand'], values: { title: 'Brand' } }] };
  const p = page(original);
  try {
    await p.save();
    assert.deepEqual(normalizeOverlay('card', p.calls[0]?.body, 3), { ...original, version: 4 }, 'an unchanged save keeps them, types included');
    p.find('[data-action="add-start"]').click();
    const row = p.find('[data-start-index="3"]');
    const [groups, value] = row.querySelectorAll('input');
    groups.value = 'brand'; groups.dispatchEvent(new p.w.Event('input'));
    const input = row.querySelector('select');
    input.value = 'title'; input.dispatchEvent(new p.w.Event('change'));
    value.value = 'Twice'; value.dispatchEvent(new p.w.Event('input'));
    await p.save();
    assert.equal(p.calls.length, 1, 'two values for the same groups and input are refused');
    assert.match(p.find('[role="alert"]').textContent, /two starting values/);
    groups.value = 'sales'; groups.dispatchEvent(new p.w.Event('input'));
    value.value = '["a", 1]'; value.dispatchEvent(new p.w.Event('input'));
    await p.save();
    assert.deepEqual(p.calls.at(-1)?.body.defaults, [...original.defaults as unknown[], { groups: ['sales'], values: { title: ['a', 1] } }]);
    for (let i = 0; i < 4; i++) p.find('[data-action="remove-start"]').click();
    const credential = [...p.editor.element.querySelectorAll('select')].find((s: any) => [...s.options].some((o: any) => o.value === 'org-identity')) as any;
    credential.value = ''; credential.dispatchEvent(new p.w.Event('change'));
    await p.save();
    assert.equal(p.calls.at(-1)?.body.defaults, undefined);
    assert.equal(p.calls.at(-1)?.body.enforce, undefined);
  } finally { p.cleanup(); }
});

test('explicit edits accept JSON choices, comma shorthand, and an intentionally blank locked value', async () => {
  const p = page({ inputAccess: { title: [{ groups: ['*'], level: 'choice', allow: ['old'] }] } });
  try {
    p.input('[data-rule-choices]', '["blue, green", "42", 42, {"x":1}]');
    await p.save();
    assert.deepEqual(p.calls.at(-1)?.body.inputAccess.title[0].allow, ['blue, green', '42', 42, { x: 1 }]);
    p.input('[data-rule-choices]', 'blue, 42, false');
    await p.save();
    assert.deepEqual(p.calls.at(-1)?.body.inputAccess.title[0].allow, ['blue', 42, false]);
    const level = p.find('.policy-rule select');
    level.value = 'locked'; level.dispatchEvent(new p.w.Event('change'));
    p.input('[data-rule-value]', '');
    await p.save();
    assert.equal(p.calls.at(-1)?.body.inputAccess.title[0].value, '');
    p.input('[data-rule-value]', '{"x":42}');
    await p.save();
    assert.deepEqual(p.calls.at(-1)?.body.inputAccess.title[0].value, { x: 42 });
  } finally { p.cleanup(); }
});

test('group names containing commas survive saves and JSON group lists validate before writing', async () => {
  const original: ToolOverlay = { toolId: 'card', version: 1, visibility: { groups: ['Sales, EMEA'] },
    inputAccess: { title: [{ groups: ['Sales, EMEA', 'brand'], level: 'locked', value: 'Title' }] } };
  const p = page(original);
  try {
    await p.save();
    assert.deepEqual(normalizeOverlay('card', p.calls[0]?.body, 1), { ...original, version: 2 });
    p.input('[data-rule-groups]', '["Sales, Americas", "brand"]');
    await p.save();
    assert.deepEqual(p.calls.at(-1)?.body.inputAccess.title[0].groups, ['Sales, Americas', 'brand']);
    for (const groups of ['["broken"', '[42]']) {
      p.input('[data-rule-groups]', groups); await p.save();
      assert.equal(p.calls.length, 2);
      assert.match(p.find('[role="alert"]').textContent, /JSON array of names/);
    }
  } finally { p.cleanup(); }
});

test('rule moves remove shadow warnings and change the real group resolution', async () => {
  const p = page({ inputAccess: { title: [
    { groups: ['*'], level: 'locked', value: 'Everyone' },
    { groups: ['brand'], level: 'editable' },
  ] } });
  try {
    assert.match(p.find('[data-rule-index="1"] [data-rule-warning]').textContent, /never apply.*rule 1/);
    p.find('[data-rule-index="1"] [data-action="move-up"]').click();
    assert.equal(p.find('[data-rule-index="1"] [data-rule-warning]').hidden, true);
    assert.equal(p.w.document.activeElement, p.find('[data-rule-index="0"] [data-rule-groups]'));
    await p.save();
    const saved = normalizeOverlay('card', p.calls[0]?.body, 0);
    assert.ok(saved);
    assert.equal(resolveInputAccess(saved, 'title', ['brand']).level, 'editable');
    assert.equal(resolveInputAccess(saved, 'title', ['marketing']).value, 'Everyone');
    p.find('[data-rule-index="0"] [data-action="move-down"]').click();
    assert.equal(p.find('[data-rule-index="1"] [data-rule-warning]').hidden, false);
  } finally { p.cleanup(); }
});

test('new exceptions are inserted above the catch-all and cannot save with blank groups', async () => {
  const p = page({ inputAccess: { title: [{ groups: ['*'], level: 'locked', value: 'Everyone' }] } });
  try {
    p.find('[data-action="add-rule"]').click();
    assert.equal(p.find('[data-rule-index="0"] [data-rule-groups]').value, '');
    assert.equal(p.find('[data-rule-index="1"] [data-rule-groups]').value, '*');
    await p.save();
    assert.equal(p.calls.length, 0);
    assert.match(p.find('[role="alert"]').textContent, /needs at least one group/);
    assert.equal(p.find('[data-rule-groups]').getAttribute('aria-invalid'), 'true');
    assert.equal(p.w.document.activeElement, p.find('[data-rule-groups]'));
    p.input('[data-rule-groups]', 'brand');
    await p.save();
    assert.equal(p.calls.length, 1);
    assert.deepEqual(p.calls[0]?.body.inputAccess.title.map((r: any) => r.groups), [['brand'], ['*']]);
  } finally { p.cleanup(); }
});

test('invalid and empty choice lists retain drafts without making a request', async () => {
  const p = page({ inputAccess: { title: [{ groups: ['*'], level: 'choice', allow: ['old'] }] } });
  try {
    for (const value of ['["broken"', '[]', '']) {
      p.input('[data-rule-choices]', value);
      await p.save();
      assert.equal(p.calls.length, 0);
      assert.ok(p.find('[role="alert"]').textContent);
      assert.equal(p.find('[data-rule-choices]').value, value);
      assert.equal(p.editor.isDirty(), true);
    }
  } finally { p.cleanup(); }
});

test('close and browser unload protect a draft; Keep editing and explicit discard work', () => {
  const p = page();
  try {
    p.input('input', 'Draft name');
    const unload = new p.w.Event('beforeunload', { cancelable: true });
    assert.equal(p.w.dispatchEvent(unload), false);
    p.find('[data-action="close"]').click();
    assert.equal(p.counts().closed, 0);
    p.find('.policy-discard button').click();
    assert.equal(p.editor.isDirty(), true);
    assert.equal(p.find('.policy-discard').childElementCount, 0);
    p.find('[data-action="close"]').click();
    p.find('[data-action="discard"]').click();
    assert.equal(p.counts().closed, 1);
    assert.equal(p.editor.isDirty(), false);
    p.editor.dispose();
    assert.equal(p.w.dispatchEvent(new p.w.Event('beforeunload', { cancelable: true })), true);
  } finally { p.cleanup(); }
});

test('failed and pending saves retain the draft and prevent leaving mid-request', async () => {
  let reject: (error: Error) => void = () => {};
  const p = page({}, () => new Promise((_, fail) => { reject = fail; }));
  try {
    p.input('input', 'Draft');
    p.find('[data-action="save"]').click();
    assert.equal(p.editor.isBusy(), true);
    assert.equal(p.find('fieldset').disabled, true);
    let left = false;
    p.editor.requestDiscard(() => { left = true; });
    assert.equal(left, false);
    assert.match(p.find('.policy-discard').textContent, /Wait for the save/);
    reject(new Error('Service unavailable')); await pause();
    assert.equal(p.editor.isBusy(), false);
    assert.equal(p.find('fieldset').disabled, false);
    assert.equal(p.find('input').value, 'Draft');
    assert.equal(p.editor.isDirty(), true);
    assert.match(p.find('[role="alert"]').textContent, /Service unavailable/);
    assert.equal(p.counts().saved, 0);
  } finally { p.cleanup(); }
});

test('watermark UI offers Until approved and says when it needs a chain', async () => {
  for (const saved of [false, true]) {
    const p = page(saved ? { enforce: { watermark: 'until-approved', formats: ['svg'] } } : {});
    try {
      const select = p.find('.policy-fields > .formrow select');
      assert.deepEqual(Array.from(select.options, (o: any) => o.value), ['', 'never', 'always', 'until-approved']);
      const warning = p.find('.policy-warning');
      if (saved) {
        assert.match(warning.textContent, /No approval chain is set/);
        assert.doesNotMatch(warning.textContent, /not enforced/);
        await p.save();
        assert.deepEqual(p.calls[0]?.body.enforce, { formats: ['svg'], watermark: 'until-approved' });
        select.value = 'always'; select.dispatchEvent(new p.w.Event('change'));
        assert.equal(warning.textContent, '', 'other rules need no note');
        await p.save();
        assert.deepEqual(p.calls.at(-1)?.body.enforce, { formats: ['svg'], watermark: 'always' });
      } else assert.equal(warning.textContent, '');
    } finally { p.cleanup(); }
  }
});

test('Until approved with a bound chain says what it does', async () => {
  const p = page({ enforce: { watermark: 'until-approved', escalation: 'brand' } });
  try {
    assert.match(p.find('.policy-warning').textContent, /show PREVIEW until a reviewer approves/);
  } finally { p.cleanup(); }
});

test('the approval chain for a tool is chosen from the list, keeps a saved chain and normalizes through the writer', async () => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'https://work.test/admin#/policy', runScripts: 'outside-only' });
  const w = dom.window;
  w.eval(`${consoleSource}; window.testEl = el; window.testField = field;`);
  const posts: any[] = [];
  const editor = createToolPolicyEditor({ id: 'card', name: 'Card', inputs: [], overlay: { toolId: 'card', version: 1, enforce: { escalation: 'gone', formats: ['png'] } } }, {
    el: w.testEl, field: w.testField, onSaved: () => {}, onClose: () => {},
    chains: async () => [{ id: 'brand', name: 'Brand review' }],
    api: async (_path: string, options: any) => { posts.push(options.body); return {}; },
  });
  w.document.getElementById('app').append(editor.element);
  await pause();
  const select = [...editor.element.querySelectorAll('select')].find((s: any) => [...s.options].some((o: any) => o.textContent === 'No chain')) as any;
  assert.deepEqual([...select.options].map((o: any) => o.textContent), ['No chain', 'Brand review', 'gone (not found)']);
  assert.equal(select.value, 'gone', 'a chain the list no longer names stays visible and selected');
  select.value = 'brand';
  select.dispatchEvent(new w.Event('change', { bubbles: true }));
  editor.element.querySelector('[data-action="save"]').click();
  await pause();
  assert.deepEqual(posts[0].enforce, { formats: ['png'], escalation: 'brand' });
  assert.equal(normalizeOverlay('card', posts[0])!.enforce!.escalation, 'brand');
  assert.equal(normalizeOverlay('card', { enforce: { escalation: 'Not A Chain!' } }), null);
  editor.dispose(); dom.window.close();
});

test('stored fields unsupported by the policy writer block saves instead of being silently stripped', async () => {
  const p = page({ enforce: { escalation: 'legal', durable: 'always' as never, formats: ['svg'] } });
  try {
    p.input('input', 'New name'); await p.save();
    assert.equal(p.calls.length, 0);
    assert.match(p.find('[role="alert"]').textContent, /enforce\.durable.*blocked/);
    assert.doesNotMatch(p.find('[role="alert"]').textContent, /enforce\.escalation/, 'the writer keeps a bound chain');
    assert.equal(p.editor.isDirty(), true);
  } finally { p.cleanup(); }
});

test('a console save keeps the variant-approval switch set through the API (plans/82 M7)', async () => {
  const original: ToolOverlay = { toolId: 'card', version: 3, enforce: { watermark: 'until-approved', escalation: 'legal', approvalCovers: 'template-variants' } };
  const p = page(original);
  try {
    p.input('input', 'Renamed'); await p.save();
    assert.equal(p.calls.length, 1, 'the save is not blocked');
    assert.equal((p.calls[0]?.body as { enforce?: { approvalCovers?: string } }).enforce?.approvalCovers, 'template-variants', 'the switch stays as it was');
    assert.equal(normalizeOverlay('card', p.calls[0]?.body, 3)?.enforce?.approvalCovers, 'template-variants');
  } finally { p.cleanup(); }
});

test('the console sets and clears what one approval covers, beside the chain (plans/82 M7)', async () => {
  const p = page({ toolId: 'card', version: 3, enforce: { watermark: 'until-approved', escalation: 'legal' } });
  try {
    const covers = [...p.editor.element.querySelectorAll('select')].find((s: any) => [...s.options].some((o: any) => o.value === 'template-variants')) as any;
    assert.ok(covers, 'the switch is on the policy page');
    assert.equal(covers.value, '', 'off by default: one file');
    covers.value = 'template-variants'; covers.dispatchEvent(new p.w.Event('change'));
    assert.match(p.editor.element.textContent, /every file made from one version of a published template/);
    await p.save();
    assert.equal((p.calls[0]?.body as { enforce?: { approvalCovers?: string } }).enforce?.approvalCovers, 'template-variants');
  } finally { p.cleanup(); }
  const q = page({ toolId: 'card', version: 3, enforce: { watermark: 'until-approved', escalation: 'legal', approvalCovers: 'template-variants' } });
  try {
    const covers = [...q.editor.element.querySelectorAll('select')].find((s: any) => [...s.options].some((o: any) => o.value === 'template-variants')) as any;
    covers.value = ''; covers.dispatchEvent(new q.w.Event('change'));
    await q.save();
    assert.equal((q.calls[0]?.body as { enforce?: { approvalCovers?: string } }).enforce?.approvalCovers, undefined, 'turned off, the key goes');
  } finally { q.cleanup(); }
});

test('undeclared inputs and prototype-named inputs retain their rules when the manifest is incomplete', async () => {
  const p = page({ inputAccess: { toString: [{ groups: ['*'], level: 'locked', value: 'Safe' }] } }, undefined,
    [{ id: 'toString', label: 'Text', default: '' }, { id: 'constructor', label: 'Other', default: '' }]);
  try {
    await p.save();
    assert.equal(p.calls[0]?.body.inputAccess.toString[0].value, 'Safe');
    p.find('[data-input-id="constructor"] [data-action="add-rule"]').click();
    await p.save();
    assert.equal(p.calls.at(-1)?.body.inputAccess.constructor[0].value, '');
  } finally { p.cleanup(); }
});

test('the console router and tool switch require an explicit discard before replacing a dirty editor', async () => {
  const p = page();
  try {
    p.editor.dispose(); p.editor.element.remove(); p.w.testConsole.configure();
    const host = p.w.document.createElement('div'); p.w.document.getElementById('app').append(host);
    p.w.testConsole.renderToolPolicyEditor(p.tool, host);
    const name = host.querySelector('input'); name.value = 'Draft'; name.dispatchEvent(new p.w.Event('input'));
    p.w.testConsole.renderToolPolicyEditor({ ...p.tool, name: 'Another', id: 'another' }, host);
    assert.match(host.querySelector('h2').textContent, /Card/);
    host.querySelector('.policy-discard button').click();
    p.w.history.replaceState(null, '', '#/projects'); await p.w.testConsole.route();
    assert.equal(p.w.location.hash, '#/tools');
    assert.equal(host.querySelector('input').value, 'Draft');
    host.querySelector('[data-action="discard"]').click(); await pause();
    assert.equal(p.w.location.hash, '#/projects');
    assert.equal(p.w.document.querySelector('main h1').textContent, 'Projects');
  } finally { p.cleanup(); }
});

test('a real HTTP form save retains defaults and SVG-only enforcement, member resolution and audit', async () => {
  const pack = await mkdtemp(join(tmpdir(), 'lw-editor-'));
  const manifest = { id: 'card', name: 'Card', version: '1.0.0', engineVersion: '^1.0.0', status: 'official',
    render: { width: 400, height: 200, formats: ['svg', 'png'] },
    inputs: [{ id: 'title', label: 'Title', type: 'text', default: 'Hello' },
      { id: 'bg', label: 'Background', type: 'color', default: '#204080' }] };
  await mkdir(join(pack, 'catalog', 'tools'), { recursive: true });
  await mkdir(join(pack, 'tools', 'card'), { recursive: true });
  await writeFile(join(pack, 'catalog', 'tools', 'index.json'), JSON.stringify({ tools: [{ id: 'card', name: 'Card' }] }));
  await writeFile(join(pack, 'tools', 'card', 'tool.json'), JSON.stringify(manifest));
  await writeFile(join(pack, 'tools', 'card', 'template.html'),
    '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="200" viewBox="0 0 400 200"><rect width="400" height="200" fill="{{bg}}"/><text x="20" y="110">{{title}}</text></svg>');
  const original: ToolOverlay = { toolId: 'card', version: 4, defaults: { bg: '#112233' },
    enforce: { formats: ['svg'] }, inputAccess: { title: [
      { groups: ['*'], level: 'locked', value: 'Old' }, { groups: ['brand'], level: 'editable' },
    ] } };
  const store = createMemoryStore({ overlays: [original], grants: ['brand', 'marketing'].map((group) => ({
    principal: `group:${group}`, action: 'export.server', resource: '*', effect: 'allow',
  })) });
  const config = parseConfig(JSON.stringify({ instance: { name: 'Editor test', baseUrl: 'http://localhost', pack },
    dev: { enabled: true, users: [{ email: 'admin@test', groups: ['admin'] },
      { email: 'brand@test', groups: ['brand'] }, { email: 'marketing@test', groups: ['marketing'] }] },
    rateLimit: { enabled: false } }));
  const app = buildApp({ config, store, secrets: { session: 'editor-test-session', link: 'editor-test-link' } });
  const server = createServer((req, res) => void app(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  const login = async (email: string) => {
    const response = await fetch(`${base}/api/auth/dev?email=${encodeURIComponent(email)}`, { redirect: 'manual' });
    assert.equal(response.status, 302);
    return response.headers.getSetCookie().find((cookie) => cookie.startsWith('lw_session='))!.split(';')[0]!;
  };
  let p: ReturnType<typeof page> | undefined;
  try {
    const cookie = await login('admin@test');
    const listing = await (await fetch(`${base}/api/v1/policy/tools`, { headers: { cookie } })).json() as { tools: Array<{ overlay: ToolOverlay }> };
    p = page(listing.tools[0]!.overlay, async (path, options) => {
      const response = await fetch(base + path, { method: 'PUT', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(options.body) });
      const saved = await response.json(); assert.equal(response.status, 200, JSON.stringify(saved)); return saved;
    });
    p.input('[data-rule-value]', 'New lock');
    p.find('[data-rule-index="1"] [data-action="move-up"]').click();
    await p.save();
    assert.equal(p.counts().saved, 1, p.find('[role="alert"]').textContent);
    const saved = (await store.listOverlays()).get('card')!;
    assert.equal(saved.version, 5);
    assert.deepEqual(saved.enforce, original.enforce);
    assert.deepEqual(saved.defaults, original.defaults);
    const audit = (await store.listAudit()).find((event) => event.action === 'policy.overlay.edit');
    assert.deepEqual(audit?.payload?.before, original);
    assert.deepEqual(audit?.payload?.after, saved);
    for (const group of ['brand', 'marketing']) {
      const member = await login(`${group}@test`);
      const org = await (await fetch(`${base}/api/v1/org-config`, { headers: { cookie: member } })).json() as any;
      assert.deepEqual(org.tools.card.formats, ['svg']);
      const access = org.tools.card.inputs?.find((input: any) => input.id === 'title')?.access;
      if (group === 'brand') assert.equal(access, undefined, 'the ordered exception permits brand edits');
      else assert.equal(access.value, 'New lock');
      const png = await fetch(`${base}/render/card.png`, { headers: { cookie: member } });
      assert.equal(png.status, 403);
      assert.equal((await png.json() as any).error.code, 'FORMAT_NOT_ALLOWED');
      const svg = await fetch(`${base}/render/card.svg`, { headers: { cookie: member } });
      assert.equal(svg.status, 200);
      const text = await svg.text();
      if (group === 'marketing') assert.match(text, /New lock/);
    }
  } finally {
    p?.cleanup(); server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(pack, { recursive: true, force: true });
  }
});

test('Takes from the company offers a picture input the logos and the mark, and a text input the details', () => {
  const view = page({ bindings: { heading: 'logo' } }, undefined, [
    { id: 'company', label: 'Issued by', type: 'text', default: '' },
    { id: 'logo', label: 'Event logo', type: 'asset', default: '' },
    { id: 'heading', label: 'Title', type: 'text', default: '' },
    { id: 'seal', label: 'Seal', type: 'boolean', default: true },
  ]);
  const choices = (label: string) => [...view.find(`select[aria-label="What ${label} takes from the company"]`).options].map((o: { value: string }) => o.value);
  assert.deepEqual(choices('Event logo'), ['', 'logo', 'logoLight', 'logoDark', 'mark']);
  assert.deepEqual(choices('Issued by'), ['', 'name', 'website', 'contact', 'contactEmail', 'contactPhone', 'address', 'currency', 'taxNote']);
  assert.ok(choices('Title').includes('logo'), 'a choice saved earlier stays listed so it can be kept or cleared');
  assert.equal(view.find('select[aria-label="What Seal takes from the company"]'), null, 'a switch holds no company detail');
  view.dom.window.close();
});
