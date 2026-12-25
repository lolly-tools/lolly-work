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

test('each configured persona has one sign-in link in role order', () => {
  for (const u of users) {
    const href = `/api/auth/dev?email=${encodeURIComponent(u.email)}&amp;returnTo=/admin`;
    assert.equal(html.split(`href="${href}"`).length - 1, 1, `${u.email} has one sign-in link`);
  }
  const cards = html.split('<li class="persona">').slice(1).map((part) => part.split('</li>')[0] ?? '');
  assert.equal(cards.length, users.length);
  const headings = cards.map((card) => /<h3>([^<]+)<\/h3>/.exec(card)?.[1]);
  assert.deepEqual(headings, ['Brand Lead', 'Marketing', 'Partner', 'Admin']);
  for (const card of cards) {
    assert.equal((card.match(/<a /g) ?? []).length, 1, 'one button in a card');
    assert.equal((card.match(/<p>/g) ?? []).length, 1, 'one summary line in a card');
    assert.match(card, /aria-label="Sign in as [^"]+">Enter as [^<]+ <span class="cta-arrow"/);
  }
});

test('the page runs topbar, hero, personas, what Work adds, then self-hosting', () => {
  const at = (needle: string) => {
    const i = html.indexOf(needle);
    assert.ok(i >= 0, `${needle} is on the page`);
    return i;
  };
  const order = [
    at('class="topbar"'),
    at('class="sandbox-pill"'),
    at('<h1 id="hero-title">'),
    at('class="personas"'),
    at('id="what"'),
    at('id="self-host"'),
    at('<footer class="site-footer">'),
  ];
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.equal((html.match(/<h1\b/g) ?? []).length, 1);
  assert.equal((html.split('id="what"')[1] ?? '').split('</section>')[0]!.match(/<li class="pillar-card">/g)?.length, 3, 'three capability pillars');
});

test('the security widget and its data are gone', () => {
  for (const gone of ['security-platform', 'arch-data', 'arch-', 'data-scenario', 'data-lens', 'eyebrow']) {
    assert.ok(!html.includes(gone), `${gone} is not on the page`);
  }
  const script = readFileSync(new URL('../console/landing.js', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../console/landing.css', import.meta.url), 'utf8');
  assert.doesNotMatch(script, /arch-|scenario/);
  assert.doesNotMatch(css, /\.arch|\.architecture|\.eyebrow/);
  assert.deepEqual([...html.matchAll(/<script\b[^>]*>/g)].map((m) => m[0]), ['<script type="module" src="/admin/landing.js">']);
});

test('the header carries the subtle sandbox pill and direct studio and documentation links', () => {
  assert.match(html, /class="sandbox-pill"[^>]*>.*Demo sandbox · resets periodically<\/span>/);
  assert.ok(!html.includes('sandbox-mark'), 'no heavy warning banner');
  assert.ok(html.includes('href="https://lolly.tools">Open Lolly Studio</a>'));
  assert.ok(html.includes('href="https://lolly.tools/info/">Documentation</a>'));
});

test('self-hosting lists the four install routes and resolves canonical /info documentation links', () => {
  const section = (html.split('id="self-host"')[1] ?? '').split('</section>')[0] ?? '';
  const titles = [...section.matchAll(/<h3><a class="host-link" href="([^"]+)">([^<]+)<\/a><\/h3>/g)].map((m) => ({ href: m[1]!, title: m[2]! }));
  assert.deepEqual(titles.map((t) => t.title), [
    'Kubernetes / Helm',
    'Docker Compose &amp; Linux',
    'YunoHost',
    'Cloud &amp; Enterprise',
  ]);
  for (const t of titles) assert.match(t.href, /^https:\/\/lolly\.tools\/info\/operate\/[a-z-]+\.html(?:#[a-z0-9-]+)?$/);
  assert.ok(section.includes('Chart 9.8.7'));
  assert.ok(section.includes('Image 9.8.7'));
  assert.ok(!html.includes('/admin#/docs'), 'no console docs links');

  const combined = demoLandingHtml({
    ...config,
    instance: { ...config.instance, shellDir: '/srv/lolly-web' },
  } as InstanceConfig);
  assert.ok(combined.includes('href="/info/">Documentation</a>'));
  assert.ok(combined.includes('href="/info/operate/platform-deployment.html"'));

  const split = demoLandingHtml({
    ...config,
    instance: { ...config.instance, appUrl: 'https://lolly.example.com/' },
  } as InstanceConfig);
  assert.ok(split.includes('href="https://lolly.example.com/info/">Documentation</a>'));
  assert.ok(split.includes('href="https://lolly.example.com/info/operate/cloud-deployment.html"'));
});

test('the release link carries the version it was given and no other', () => {
  assert.ok(html.includes('/releases/tag/v9.8.7"'), 'the version passed in');
  assert.ok(html.includes('Lolly Work 9.8.7 release notes'));
  assert.ok(html.includes('Release v9.8.7 · MPL-2.0'));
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
  assert.ok(!empty.includes('href="#roles"'));
  assert.ok(empty.includes('No demo roles are set up on this instance.'));
});

test('the campaign links directly to the available roles and shows the console', () => {
  assert.match(html, /href="#roles"/);
  assert.match(html, /id="roles" tabindex="-1"/);
  assert.match(html, /src="\/admin\/form\/console.svg"[^>]+alt="[^"]+sidebar/);
  assert.match(html, /src="\/admin\/form\/form-0.svg"/);
  const css = readFileSync(new URL('../console/landing.css', import.meta.url), 'utf8');
  assert.doesNotMatch(css, /letter-spacing:\s*-/);
  assert.match(css, /prefers-reduced-motion: no-preference/);
});

test('only the configured public demo invites indexing, emits OpenGraph and JSON-LD, and marks sign-in links nofollow', () => {
  const approved = ['https://lolly.work/', 'https://lolly.work', 'https://www.lolly.work/', 'https://www.lolly.work'];
  for (const baseUrl of [...approved, 'http://lolly.work', 'https://lolly.work.example', 'https://www.lolly.work.example', 'https://www.lolly.work/private', 'https://example.org']) {
    const page = demoLandingHtml({ ...config, instance: { ...config.instance, baseUrl } }, { version: '9.8.7' });
    const visible = approved.includes(baseUrl);
    assert.equal(page.includes('content="noindex, nofollow"'), !visible);
    assert.equal(page.includes('content="index, follow"'), visible);
    assert.equal(page.includes('rel="canonical" href="https://www.lolly.work/"'), visible);
    assert.equal(page.includes('property="og:url" content="https://www.lolly.work/"'), visible);
    assert.equal(page.includes('href="https://www.lolly.work/llms.txt"'), visible);
    assert.equal(page.includes('application/ld+json'), visible);
    assert.equal(page.split('rel="nofollow" href="/api/auth/dev').length - 1, users.length);
    if (visible) {
      const ldMatch = /<script type="application\/ld\+json">([^<]+)<\/script>/.exec(page);
      assert.ok(ldMatch, 'JSON-LD script is present on public demo');
      const ld = JSON.parse(ldMatch[1]!);
      assert.equal(ld['@type'], 'SoftwareApplication');
      assert.equal(ld.url, 'https://www.lolly.work/');
      assert.match(page, /<div data-nosnippet><ul class="personas">/);
      assert.equal(ld.license, 'https://www.mozilla.org/en-US/MPL/2.0/');
      assert.equal(ld.softwareVersion, '9.8.7');
      assert.ok(Array.isArray(ld.sameAs) && ld.sameAs.includes('https://github.com/lolly-tools/lolly-work'));
      assert.match(page, /60-second overview/);
      assert.match(page, /Administrator view/);
      assert.match(page, /Producer view/);
      assert.match(page, /90-day partner MCP tokens/);
      assert.match(page, /C2PA approvals/);
      assert.match(page, /audit heads/);
      assert.match(page, /operate\/official-installations\.html/);
      assert.match(page, /operate\/platform-deployment\.html/);
    }
  }
});

test('the guided evaluation tour only names roles available on the instance', () => {
  const preview = (n: number) => demoLandingHtml({ ...config, dev: { ...config.dev, users: users.slice(n) } });
  assert.match(html, /Take a 5-minute guided evaluation/);
  assert.match(html, /info\/#savings/);
  assert.doesNotMatch(preview(1), /<strong>Admin/);
  assert.doesNotMatch(preview(2), /Take a 5-minute guided evaluation/);
});
