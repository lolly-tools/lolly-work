// SPDX-License-Identifier: MPL-2.0
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { helpTip, headingWithTip, labelWithTip } from '../console/help-tip.js';
import { readConsoleSource } from './console-source.ts';

const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom');
const appSource = readConsoleSource()
  .replace(/^import .*;$/gm, '')
  .replace(/\nboot\(\);\s*$/, '');

test('help-tip module builds SVGs via DOM APIs without innerHTML and manages popover lifecycle', () => {
  const helpTipSource = readFileSync(new URL('../console/help-tip.js', import.meta.url), 'utf8');
  assert.ok(!helpTipSource.includes('innerHTML'), 'console/help-tip.js must never use innerHTML');

  const dom = new JSDOM('<div id="root"><button id="outside" type="button">Outside</button></div>', {
    url: 'https://work.test/admin',
  });
  const doc = dom.window.document;
  try {
    const root = doc.getElementById('root');
    const first = headingWithTip(doc, 'h2', 'Service tokens', 'Bearer tokens authenticate non-interactive callers.');
    const second = labelWithTip(doc, 'Callback URL', 'Register this exact redirect endpoint with your identity provider.', 'cb-input');
    const inline = helpTip(doc, ['Line one.', 'Line two.'], 'Chain integrity');
    root.append(first, second, inline);

    // Heading text stays clean while container textContent still exposes hidden help text.
    assert.equal(first.querySelector('h2').textContent, 'Service tokens');
    assert.ok(first.textContent.includes('Bearer tokens authenticate non-interactive callers.'));

    const buttons = [...root.querySelectorAll('.help-tip-btn')] as any[];
    const pops = [...root.querySelectorAll('.help-tip-pop')] as any[];
    assert.equal(buttons.length, 3);
    assert.equal(pops.length, 3);

    assert.equal(buttons[0].getAttribute('aria-label'), 'About Service tokens');
    assert.equal(buttons[0].getAttribute('aria-expanded'), 'false');
    assert.equal(pops[0].hidden, true);
    assert.ok(buttons[0].querySelector('svg circle'));

    // Opening first popover reveals it and marks aria-expanded.
    buttons[0].click();
    assert.equal(pops[0].hidden, false);
    assert.equal(buttons[0].getAttribute('aria-expanded'), 'true');

    // Opening second popover closes the first (mutual exclusion).
    buttons[1].click();
    assert.equal(pops[0].hidden, true);
    assert.equal(buttons[0].getAttribute('aria-expanded'), 'false');
    assert.equal(pops[1].hidden, false);
    assert.equal(buttons[1].getAttribute('aria-expanded'), 'true');

    // Clicking the close button hides the popover and restores focus to its trigger.
    const closeSecond = pops[1].querySelector('.help-tip-close');
    closeSecond.click();
    assert.equal(pops[1].hidden, true);
    assert.equal(buttons[1].getAttribute('aria-expanded'), 'false');
    assert.equal(doc.activeElement, buttons[1]);

    // Escape closes an open popover and restores focus to its trigger.
    buttons[2].click();
    assert.equal(pops[2].hidden, false);
    doc.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    assert.equal(pops[2].hidden, true);
    assert.equal(buttons[2].getAttribute('aria-expanded'), 'false');
    assert.equal(doc.activeElement, buttons[2]);

    // Clicking outside closes an open popover.
    buttons[0].click();
    assert.equal(pops[0].hidden, false);
    doc.getElementById('outside').click();
    assert.equal(pops[0].hidden, true);
    assert.equal(buttons[0].getAttribute('aria-expanded'), 'false');
  } finally {
    dom.window.close();
  }
});

test('app.js inline field info-tip links aria-describedby and audit view places chain integrity above filters', async () => {
  const dom = new JSDOM('<div id="app"></div><div id="live"></div><div id="tip"></div>', {
    url: 'https://work.test/admin#/audit',
    runScripts: 'outside-only',
  });
  const w = dom.window;
  try {
    w.requestAnimationFrame = (fn: () => void) => setTimeout(fn, 0);
    w.fetch = async (url: string) => {
      if (url.startsWith('/api/v1/audit')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            chain: { ok: true, retiredKeyRows: 0, unkeyed: 0 },
            total: 12,
            matched: 12,
            events: [],
            nextBefore: null,
          }),
          text: async () => '',
        };
      }
      if (url.startsWith('/api/v1/activity')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ days: [] }),
          text: async () => '',
        };
      }
      return { ok: false, status: 404, statusText: 'Not Found', json: async () => null, text: async () => '' };
    };

    w.eval(`${appSource}\nwindow.testHelpers = { field, el, viewAudit, setSession: s => { session = s; } };`);
    w.testHelpers.setSession({ console: { views: { audit: true }, actions: ['audit:read'] } });

    const input = w.testHelpers.el('input', { type: 'text' });
    const wrapped = w.testHelpers.field('Allowed domains', input, {}, 'Comma-separated domain names.');
    w.document.body.append(wrapped);
    const pop = wrapped.querySelector('.help-tip-pop');
    const btn = wrapped.querySelector('.help-tip-btn');
    assert.ok(pop && btn);
    assert.equal(pop.hidden, true);
    assert.equal(input.getAttribute('aria-describedby'), pop.id);
    btn.click();
    assert.equal(pop.hidden, false);

    const main = w.document.getElementById('app');
    await w.testHelpers.viewAudit(main, new URLSearchParams());
    const cards = [...main.querySelectorAll('.card')] as any[];
    assert.ok(cards.length >= 2);
    assert.ok(cards[0].classList.contains('audit-health-card'), 'chain integrity card appears above filter card');
    assert.ok(cards[0].textContent.includes('Chain intact'));
    assert.ok(cards[0].textContent.includes('cryptographic hash'), 'hash-chain details remain accessible inside the info-tip');
    assert.ok(cards[1].querySelector('details.filters-more'), 'secondary audit filters fold into progressive disclosure');
  } finally {
    w.close();
  }
});
