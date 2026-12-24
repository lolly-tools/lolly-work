// SPDX-License-Identifier: MPL-2.0
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { readConsoleSource } from './console-source.ts';
const submitSource = readFileSync(new URL('../console/catalog-submit.js', import.meta.url), 'utf8').replace(/^import .*;$/gm, '').replace(/^export /gm, '');
const audienceSource = readFileSync(new URL('../console/share-audience.js', import.meta.url), 'utf8').replace(/^export /gm, '');
const { JSDOM } = createRequire(import.meta.url)('jsdom');
const source = readConsoleSource().replace(/^import .*;$/gm, '').replace(/\nboot\(\);\s*$/, '');

test('the contribution form sends a variation and requested recipients without a password in the URL', async () => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'https://work.test', runScripts: 'outside-only' });
  const w = dom.window;
  w.eval(`${source}; ${audienceSource}; ${submitSource}; window.helpers = { el, field }; window.createSubmitPanel = createSubmitPanel;`);
  const originalFetch = w.fetch;
  let posted: URL | undefined;
  w.fetch = (async (path: string, init?: RequestInit) => {
    if (init?.method === 'POST') posted = new URL(path, 'https://work.test');
    return new Response(JSON.stringify(init?.method ? { assetId: 'inst/new', state: 'submitted' } : { tools: [] }));
  }) as typeof fetch;
  try {
    const panel = w.createSubmitPanel({ ...w.helpers, toast() {}, onClose() {}, assets: [{ id: 'inst/source', name: 'Source' }], variationOf: 'inst/source' });
    w.document.body.append(panel.element);
    const input = panel.element.querySelector('input[type=file]');
    Object.defineProperty(input, 'files', { value: [new File(['bytes'], 'tall.png', { type: 'image/png' })] });
    input.dispatchEvent(new w.Event('change'));
    const mode = panel.element.querySelector('[aria-label="Sharing audience"]'); mode.value = 'restricted'; mode.dispatchEvent(new w.Event('change'));
    panel.element.querySelector('input[placeholder="alex@example.com"]').value = 'alex@example.com';
    panel.element.querySelector('form').dispatchEvent(new w.Event('submit', { cancelable: true }));
    for (let i = 0; i < 100 && !posted; i++) await new Promise(r => setTimeout(r, 5));
    assert.ok(posted); assert.equal(posted.searchParams.get('variationOf'), 'inst/source');
    assert.deepEqual(JSON.parse(posted.searchParams.get('sharing')!), { mode: 'restricted', users: ['alex@example.com'], groups: [] });
    assert.equal(posted.searchParams.has('password'), false);
    assert.equal(posted.searchParams.has('type'), false);
    for (let i = 0; i < 100 && !/waiting for review/.test(panel.element.textContent); i++) await new Promise(r => setTimeout(r, 5));
    assert.match(panel.element.textContent, /waiting for review/);
  } finally { w.fetch = originalFetch; w.close(); }
});

test('reviewers see the frozen audience and source, and can approve without an editable metadata form', () => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'https://work.test', runScripts: 'outside-only' });
  const w = dom.window;
  w.matchMedia = () => ({ matches: true }); w.requestAnimationFrame = () => {};
  w.eval(`${source}; ${audienceSource}; window.review = renderSubmissionReview;`);
  const panel = w.review({ id: 'inst/new', name: 'Portrait', type: 'image', state: 'submitted', relation: 'inbox', frozen: true,
    sharing: { mode: 'restricted', users: [], groups: ['design'] }, variationOf: { id: 'inst/source', version: 2 }, tags: [], formats: [] }, w.document.getElementById('app'), null, [], null);
  assert.match(panel.textContent, /group design/); assert.match(panel.textContent, /inst\/source, version 2/);
  assert.equal([...panel.querySelectorAll('button')].some(b => b.textContent === 'Save metadata'), false);
  assert.equal([...panel.querySelectorAll('button')].some(b => /Approve/.test(b.textContent)), true);
  w.close();
});
