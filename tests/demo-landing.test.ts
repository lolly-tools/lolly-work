// SPDX-License-Identifier: MPL-2.0
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { demoLandingHtml } from '../server/src/lib/demo-landing.ts';
import type { InstanceConfig } from '../server/src/config/instance.ts';

const users = [
  { email: 'admin@lolly.example', groups: ['admin'] },
  { email: 'brand@lolly.example', groups: ['brand-team', 'approver'] },
  { email: 'marketer@lolly.example', groups: ['marketing'] },
  { email: 'contractor@lolly.example', groups: ['contractors'] },
];
const config = {
  instance: { name: 'Test Sandbox', baseUrl: 'https://fallback.example' },
  dev: { enabled: true, users },
} as InstanceConfig;
const html = demoLandingHtml(config, { version: '9.8.7' });

test('each configured persona has one sign-in link to the dev route', () => {
  for (const u of users) {
    const href = `/api/auth/dev?email=${encodeURIComponent(u.email)}&amp;returnTo=/admin`;
    assert.equal(html.split(`href="${href}"`).length - 1, 1, `${u.email} has one sign-in link`);
  }
  assert.equal((html.match(/<li class="persona">/g) ?? []).length, users.length);
  // One surface per role: a card holds a picture, a name, one line and one button.
  for (const card of html.split('<li class="persona">').slice(1).map((part) => part.split('</li>')[0] ?? '')) {
    assert.equal((card.match(/<a /g) ?? []).length, 1, 'one button in a card');
    assert.equal((card.match(/<p>/g) ?? []).length, 1, 'one line in a card');
    assert.match(card, /aria-label="Sign in as [^"]+">Sign in<\/a>/);
  }
});

test('the page runs hero, personas, what Work adds, then self-hosting', () => {
  const at = (needle: string) => {
    const i = html.indexOf(needle);
    assert.ok(i >= 0, `${needle} is on the page`);
    return i;
  };
  const order = [at('<h1>'), at('class="personas"'), at('class="sandbox"'), at('id="what"'), at('id="self-host"'), at('<footer>')];
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.equal((html.match(/<h1>/g) ?? []).length, 1);
  assert.equal((html.split('id="what"')[1] ?? '').split('</section>')[0]!.match(/<li>/g)?.length, 3, 'three points');
});

test('the security widget and its data are gone', () => {
  for (const gone of ['security-platform', 'arch-data', 'arch-', 'data-scenario', 'data-lens', 'eyebrow']) {
    assert.ok(!html.includes(gone), `${gone} is not on the page`);
  }
  const script = readFileSync(new URL('../console/landing.js', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../console/landing.css', import.meta.url), 'utf8');
  assert.doesNotMatch(script, /arch-|scenario/);
  assert.doesNotMatch(css, /\.arch|\.architecture|\.eyebrow/);
  // No inline script: the page loads one same-origin module and nothing else.
  assert.deepEqual([...html.matchAll(/<script\b[^>]*>/g)].map((m) => m[0]), ['<script type="module" src="/admin/landing.js">']);
});

test('the sandbox notice is one plain line beside the personas', () => {
  const line = /<p class="sandbox">([^<]+)<\/p>/.exec(html)?.[1] ?? '';
  assert.match(line, /sandbox resets/);
  assert.ok(line.length < 120, 'one short line');
  assert.ok(!html.includes('sandbox-mark'), 'no warning banner');
});

test('self-hosting lists Kubernetes and Rancher first and links to pages on lolly.tools', () => {
  const section = (html.split('id="self-host"')[1] ?? '').split('</section>')[0] ?? '';
  const titles = [...section.matchAll(/<h3><a href="([^"]+)">([^<]+)<\/a><\/h3>/g)].map((m) => ({ href: m[1]!, title: m[2]! }));
  assert.deepEqual(titles.map((t) => t.title), ['Kubernetes and Rancher', 'Docker Compose', 'YunoHost', 'SUSE and cloud']);
  for (const t of titles) assert.match(t.href, /^https:\/\/lolly\.tools\/info\/operate\/[a-z-]+\.html(?:#[a-z0-9-]+)?$/);
  assert.ok(html.includes('href="https://lolly.tools/info/"'), 'docs link');
  assert.ok(html.includes('href="https://lolly.tools"'), 'lolly.tools link');
  assert.ok(!html.includes('/admin#/docs'), 'no console docs links');
});

test('the release link carries the version it was given and no other', () => {
  assert.ok(html.includes('/releases/tag/v9.8.7"'), 'the version passed in');
  assert.ok(html.includes('Lolly Work 9.8.7 release notes'));
  for (const bare of [demoLandingHtml(config), demoLandingHtml(config, { version: 'unknown' }), demoLandingHtml(config, { version: '"><b>' })]) {
    assert.ok(bare.includes('/lolly-work/releases" rel="noopener">Release notes and downloads</a>'), 'a link with no version');
    assert.doesNotMatch(bare, /releases\/tag|\.tgz|archive\/refs/);
    assert.doesNotMatch(bare.replace(/<svg[\s\S]*?<\/svg>/g, '').replace(/MPL-2\.0/g, ''), /\b\d+\.\d+\.\d+\b/, 'no version number written into the page');
  }
  const source = readFileSync(new URL('../server/src/lib/demo-landing.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(source.replace(/const FOUNDED_BY_SUSE_SVG =[\s\S]*?<\/svg>';/, ''), /\bv?\d+\.\d+\.\d+\b/, 'no version number in the source');
});

test('the copy keeps to plain punctuation', () => {
  const text = html.replace(/<svg[\s\S]*?<\/svg>/g, '').replace(/<[^>]+>/g, ' ');
  assert.doesNotMatch(text, /—|–/, 'no dashes');
  assert.doesNotMatch(text, /\w, [\w ]+, (?:and|or) /, 'no Oxford comma');
});

test('a sandbox with no personas says so', () => {
  const empty = demoLandingHtml({ ...config, dev: { enabled: true, users: [] } } as unknown as InstanceConfig);
  assert.ok(empty.includes('No demo roles are set up on this instance.'));
});
