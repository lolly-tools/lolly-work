// SPDX-License-Identifier: MPL-2.0
/**
 * Usability 414 handoff, project session navigation, visual sign-off recovery,
 * and agent connection guide contract tests (Orders 1, 2, 4, and 7).
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { webcrypto } from 'node:crypto';
import { buildApp } from '../server/src/api/app.ts';
import { createMemoryBlobStore } from '../server/src/blobs/memory.ts';
import { parseConfig } from '../server/src/config/instance.ts';
import { guestLandingHtml, linkEndHtml } from '../server/src/links/guest-page.ts';
import { createMemoryStore } from '../server/src/store/memory.ts';
import { readConsoleSource } from './console-source.ts';

const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom');
const { tokensView } = require('../console/setup.js');

const appSource = readConsoleSource()
  .replace(/^import .*;$/gm, '')
  .replace(/\nboot\(\);\s*$/, '');

const pause = (ms = 10) => new Promise<void>((resolve) => setTimeout(resolve, ms));

let pack: string;
let server: Server;
let base: string;
let ownerCookie: string;
let viewerCookie: string;
const store = createMemoryStore();

const DESIGN = '@lolly/engine';
async function designInputs() {
  const { newDesignToolDraft, designVariants, makeDesignInput } = await import(DESIGN);
  const boxes = [
    { id: 'board', kind: 'frame', x: 0, y: 0, w: 500, h: 300 },
    { id: 'text', kind: 'text', name: 'Headline', frame: 'board', text: 'Harbour notice', x: 10, y: 10, w: 200, h: 50 },
  ];
  const draft = newDesignToolDraft(designVariants(boxes, 500, 300, '#fff'), 'Harbour notice');
  const headline = makeDesignInput(draft, 'text', 'text')!;
  headline.input.id = 'headline';
  headline.input.label = 'Event headline';
  return { boxes, __designTool: draft };
}

before(async () => {
  pack = await mkdtemp(join(tmpdir(), 'lw-usability-414-'));
  const badgeTool = {
    id: 'event-badge',
    name: 'Event badge',
    version: '1.0.0',
    engineVersion: '^1.0.0',
    status: 'official',
    render: { width: 100, height: 60, formats: ['svg'] },
    inputs: [{ id: 'name', type: 'text', default: 'Guest' }],
  };
  const designTool = {
    id: 'design',
    name: 'Design',
    version: '1.0.0',
    engineVersion: '^1.0.0',
    status: 'official',
    render: { width: 500, height: 300, formats: ['svg'] },
    inputs: [],
  };
  for (const tool of [badgeTool, designTool]) {
    await mkdir(join(pack, 'tools', tool.id), { recursive: true });
    await writeFile(join(pack, 'tools', tool.id, 'tool.json'), JSON.stringify(tool));
    await writeFile(join(pack, 'tools', tool.id, 'template.html'), '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="60"/>');
  }
  for (const dir of ['assets', 'tools']) await mkdir(join(pack, 'catalog', dir), { recursive: true });
  await writeFile(join(pack, 'catalog', 'tools', 'index.json'), JSON.stringify({ version: 1, tools: [badgeTool, designTool] }));
  await writeFile(join(pack, 'catalog', 'assets', 'index.json'), JSON.stringify({ assets: [] }));

  const config = parseConfig(JSON.stringify({
    instance: { name: 'Harbour Studio', baseUrl: 'http://localhost', pack },
    rateLimit: { enabled: false },
    policy: { guestLinks: { enabled: true } },
    dev: {
      enabled: true,
      users: [
        { email: 'ada.ops@harbour.test', name: 'Ada Ops', groups: ['owner'] },
        { email: 'vera.view@harbour.test', name: 'Vera Viewer', groups: ['readers'] },
      ],
    },
  }));
  const app = buildApp({
    config,
    store,
    blobs: createMemoryBlobStore(),
    secrets: { session: 'usability-414-session', link: 'usability-414-link' },
  });
  server = createServer((req, res) => void app(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  base = `http://127.0.0.1:${addr.port}`;

  const loginAs = async (email: string) => {
    const res = await fetch(`${base}/api/auth/dev?email=${encodeURIComponent(email)}`, { redirect: 'manual' });
    return res.headers.getSetCookie().find((c) => c.startsWith('lw_session='))!.split(';')[0]!;
  };
  ownerCookie = await loginAs('ada.ops@harbour.test');
  viewerCookie = await loginAs('vera.view@harbour.test');
});

after(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (pack) await rm(pack, { recursive: true, force: true });
});

function consolePage(hash = '#/projects') {
  const dom = new JSDOM('<div id="app"></div><div id="live"></div><div id="tip"></div>', {
    url: `https://work.test/admin${hash}`,
    runScripts: 'outside-only',
  });
  const w = dom.window;
  w.matchMedia = () => ({ matches: false });
  w.requestAnimationFrame = (fn: () => void) => setTimeout(fn, 0);
  w.HTMLElement.prototype.scrollIntoView = () => {};
  Object.defineProperty(w, 'crypto', { value: webcrypto, configurable: true });
  w.URL.createObjectURL = () => 'blob:preview';
  w.URL.revokeObjectURL = () => {};
  const transferJs = readFileSync(new URL('../console/project-transfer.js', import.meta.url), 'utf8')
    .replace(/^export /gm, '');
  w.eval(`${transferJs}\n${appSource}\nwindow.exported = { el, field, viewProjects, renderProjectList, renderProjectDetail, renderApprovalCard, viewContractors, viewAgents };`);
  return { dom, w, main: w.document.getElementById('app'), x: w.exported };
}

test('Order 1: GET /api/v1/projects/:id/sessions returns project metadata and myRole for editors and viewers', async () => {
  const createdProj = await fetch(`${base}/api/v1/projects`, {
    method: 'POST',
    headers: { cookie: ownerCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Summit 2026', visibility: 'private' }),
  });
  assert.equal(createdProj.status, 201);
  const proj = await createdProj.json() as { id: string };

  const viewerUser = (await store.listUsers()).find((u) => u.email === 'vera.view@harbour.test')!;
  await store.putProjectMember({
    projectId: proj.id,
    userId: viewerUser.id,
    role: 'viewer',
    addedBy: 'test',
    addedAt: new Date().toISOString(),
  });

  const createdSes = await fetch(`${base}/api/v1/projects/${proj.id}/sessions`, {
    method: 'POST',
    headers: { cookie: ownerCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ toolId: 'event-badge', inputs: { name: 'Keynote' }, meta: { label: 'Registration QR' } }),
  });
  assert.equal(createdSes.status, 201);

  const ownerView = await (await fetch(`${base}/api/v1/projects/${proj.id}/sessions`, {
    headers: { cookie: ownerCookie },
  })).json() as { project: { id: string; name: string; myRole: string }; sessions: Array<{ label: string; updatedByName: string }> };
  assert.equal(ownerView.project.id, proj.id);
  assert.equal(ownerView.project.name, 'Summit 2026');
  assert.equal(ownerView.project.myRole, 'owner');
  assert.equal(ownerView.sessions[0]?.updatedByName, 'Ada Ops');

  const viewerRes = await (await fetch(`${base}/api/v1/projects/${proj.id}/sessions`, {
    headers: { cookie: viewerCookie },
  })).json() as { project: { id: string; name: string; myRole: string } };
  assert.equal(viewerRes.project.myRole, 'viewer');
});

test('Order 1: project deep-linking, Open vs View session actions, human editor names, and folded disclosures', async () => {
  const p = consolePage('#/projects?project=prj_summit');
  let role = 'editor';
  p.w.fetch = async (path: string) => {
    if (path === '/api/v1/projects?archived=1') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          projects: [
            { id: 'prj_summit', name: 'Summit 2026', visibility: 'private', ownerId: 'u1', sessionCount: 2, createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z' },
          ],
        }),
      };
    }
    if (path === '/api/v1/projects/prj_summit/sessions') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          project: { id: 'prj_summit', name: 'Summit 2026', myRole: role },
          sessions: [
            { id: 'ses_reg', toolId: 'qr-code', label: 'Registration QR', rev: 4, updatedBy: 'usr_opaque_99', updatedByName: 'Ada Ops', updatedAt: '2026-12-18T10:00:00Z' },
            { id: 'ses_bot', toolId: 'event-badge', label: 'Batch badge', rev: 2, updatedBy: 'svc_tok_nightly', updatedByName: null, updatedAt: '2026-12-18T11:00:00Z' },
          ],
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };

  try {
    await p.x.renderProjectList(p.main);
    const projectLinks = [...p.main.querySelectorAll('a[href="#/projects?project=prj_summit"]')];
    assert.ok(projectLinks.length >= 2, 'project name and leading Open action both deep-link to #/projects?project=prj_summit');
    const manageDisclosure = p.main.querySelector('details.row-more-actions');
    assert.ok(manageDisclosure && !manageDisclosure.open, 'Archive and Transfer are folded behind a closed Manage disclosure');

    await p.x.viewProjects(p.main, new URLSearchParams('project=prj_summit'));
    assert.equal(p.main.querySelector('h1')?.textContent, 'Summit 2026');
    const sessionLinks = [...p.main.querySelectorAll('a[href="/#/team/ses_reg"]')];
    assert.equal(sessionLinks.length, 2, 'both the session label and trailing Open button link straight to the session');
    const openAction = sessionLinks.find((a: any) => a.classList.contains('btn'));
    assert.equal(openAction.textContent, 'Open');
    assert.equal(openAction.classList.contains('primary'), true);

    assert.ok(p.main.textContent.includes('Ada Ops'), 'shows human editor name');
    assert.ok(!p.main.textContent.includes('usr_opaque_99'), 'hides opaque user ID when updatedByName is present');
    assert.ok(p.main.textContent.includes('Service token'), 'formats service token editors cleanly');
    assert.ok(!p.main.textContent.includes('svc_tok_nightly'), 'hides raw service token account ID');

    const disclosures = [...p.main.querySelectorAll('details.project-disclosure')];
    assert.equal(disclosures.length, 2);
    assert.ok(disclosures.every((d: any) => !d.open), 'Multi-edit and transfer inventory start collapsed');
    assert.ok(p.main.textContent.includes('Prepare to move this project'), 'transfer inventory stays mounted for release check');

    role = 'viewer';
    await p.x.viewProjects(p.main, new URLSearchParams('project=prj_summit'));
    const viewAction = [...p.main.querySelectorAll('a[href="/#/team/ses_reg"]')].find((a: any) => a.classList.contains('btn'));
    assert.equal(viewAction.textContent, 'View', 'read-only viewer sees View action');
    assert.equal(viewAction.classList.contains('primary'), false, 'read-only View action is non-primary');
  } finally {
    p.dom.window.close();
  }
});

test('Order 2: session guest links open /#/team/:sessionId, POST /api/v1/links returns invitation preview without leaking secrets, and field requests issue durable receipts + inviter recovery on expiry', async () => {
  const projRes = await fetch(`${base}/api/v1/projects`, {
    method: 'POST',
    headers: { cookie: ownerCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Harbour Campaign', visibility: 'private' }),
  });
  const proj = await projRes.json() as { id: string };

  const inputs = await designInputs();
  const sesRes = await fetch(`${base}/api/v1/projects/${proj.id}/sessions`, {
    method: 'POST',
    headers: { cookie: ownerCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ toolId: 'design', inputs, meta: { label: 'Harbour notice' } }),
  });
  const ses = await sesRes.json() as { id: string };

  // 1. Session guest link (without fieldRequest) routes directly to /#/team/:sessionId.
  const sesLinkRes = await fetch(`${base}/api/v1/links`, {
    method: 'POST',
    headers: { cookie: ownerCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'guest-edit', target: { toolId: 'design', sessionId: ses.id }, projectId: proj.id, ttlHours: 4 }),
  });
  assert.equal(sesLinkRes.status, 201);
  const sesLink = await sesLinkRes.json() as { id: string; url: string; invitation: { outcome: string; firstScreen: string; message: string } };
  assert.equal(sesLink.invitation.outcome, 'collaborate-session');
  assert.match(sesLink.invitation.firstScreen, /Harbour notice/);

  const sesLinkUrl = new URL(sesLink.url);
  const landingRes = await fetch(`${base}${sesLinkUrl.pathname}${sesLinkUrl.search}`, {
    headers: { accept: 'text/html' },
    redirect: 'manual',
  });
  const landingHtml = await landingRes.text();
  assert.match(landingHtml, /<title>Link to Harbour Studio<\/title>/);
  assert.doesNotMatch(landingHtml, /ada\.ops@harbour\.test|<script|og:/);
  const action = /<form class="stack" method="post" action="([^"]+)">/.exec(landingHtml)![1]!.replace(/&amp;/g, '&');
  const joinedSes = await fetch(`${base}${action}`, {
    method: 'POST',
    redirect: 'manual',
    headers: { accept: 'text/html', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ name: 'Partner Sam' }).toString(),
  });
  assert.equal(joinedSes.status, 303);
  assert.equal(joinedSes.headers.get('location'), `/#/team/${encodeURIComponent(ses.id)}`);

  const sessionGuestCookie = joinedSes.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
  const identity = await fetch(`${base}/api/auth/session`, { headers: { cookie: sessionGuestCookie } });
  assert.equal((await identity.json() as { guest: { sessionRef?: string } }).guest.sessionRef, ses.id);

  // 2. Tool guest link invitation preview omits param values and passwords.
  const toolLinkRes = await fetch(`${base}/api/v1/links`, {
    method: 'POST',
    headers: { cookie: ownerCookie, 'content-type': 'application/json' },
    body: JSON.stringify({
      kind: 'guest-edit',
      target: { toolId: 'event-badge', params: { name: 'CONFIDENTIAL_VIP_SECRET' } },
      password: 'super-secret-password',
      ttlHours: 12,
    }),
  });
  const toolLink = await toolLinkRes.json() as { invitation: { outcome: string; recipientSummary: string; message: string } };
  assert.equal(toolLink.invitation.outcome, 'use-tool');
  assert.match(toolLink.invitation.recipientSummary, /copy of Event badge with the shared settings/);
  assert.doesNotMatch(toolLink.invitation.message, /CONFIDENTIAL_VIP_SECRET|super-secret-password/);

  // Console Contractors view shows First screen preview and Copy message + link on mint.
  const cp = consolePage('#/contractors');
  cp.w.fetch = async (path: string, init: any = {}) => {
    if (path === '/api/v1/links?all=1') return { ok: true, status: 200, json: async () => ({ links: [] }) };
    if (path === '/api/v1/policy/tools') return { ok: true, status: 200, json: async () => ({ tools: [{ id: 'event-badge', name: 'Event badge' }] }) };
    if (path === '/api/v1/links' && init.method === 'POST') {
      return {
        ok: true,
        status: 201,
        json: async () => ({
          id: 'lnk_1',
          url: 'https://work.test/l/lnk_1?s=sig',
          expiresAt: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
          invitation: toolLink.invitation,
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
  try {
    await cp.x.viewContractors(cp.main);
    assert.match(cp.main.textContent, /Recipient opens a blank copy of this tool; their changes stay on their device\./);
    cp.main.querySelector('form').dispatchEvent(new cp.w.Event('submit', { cancelable: true }));
    await pause(25);
    assert.match(cp.main.textContent, /First screen:/);
    assert.match(cp.main.textContent, /Where changes go:/);
    const copyMsgBtn = [...cp.main.querySelectorAll('button')].find((b: any) => b.textContent === 'Copy message + link');
    assert.ok(copyMsgBtn, 'minted guest link offers Copy message + link');
  } finally {
    cp.dom.window.close();
  }

  // 3. Scoped field-request guest landing, durable post-submit review receipt, and expired-link inviter attribution.
  const fieldLinkRes = await fetch(`${base}/api/v1/links`, {
    method: 'POST',
    headers: { cookie: ownerCookie, 'content-type': 'application/json' },
    body: JSON.stringify({
      kind: 'guest-edit',
      target: { toolId: 'design', sessionId: ses.id, fieldRequest: { mode: 'review', ids: ['headline'] } },
      projectId: proj.id,
      fieldRevision: 1,
      ttlHours: 4,
    }),
  });
  assert.equal(fieldLinkRes.status, 201);
  const fieldLink = await fieldLinkRes.json() as { id: string; url: string; invitation: { outcome: string; message: string } };
  assert.equal(fieldLink.invitation.outcome, 'review-fields');
  assert.match(fieldLink.invitation.message, /Update Event headline for Harbour notice\. Ada Ops will review your changes/);

  const flUrl = new URL(fieldLink.url);
  const flLandingHtml = await (await fetch(`${base}${flUrl.pathname}${flUrl.search}`, { headers: { accept: 'text/html' } })).text();
  assert.match(flLandingHtml, /Update the requested fields for Harbour notice and send your changes to Ada Ops for review\. The master document stays unchanged until approved\./);
  assert.match(flLandingHtml, /<title>Link to Harbour Studio<\/title>/);
  assert.doesNotMatch(flLandingHtml, /ada\.ops@harbour\.test|<script|og:/);

  const flAction = /<form class="stack" method="post" action="([^"]+)">/.exec(flLandingHtml)![1]!.replace(/&amp;/g, '&');
  const flJoin = await fetch(`${base}${flAction}`, {
    method: 'POST',
    redirect: 'manual',
    headers: { accept: 'text/html', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ name: 'Client Pat' }).toString(),
  });
  assert.equal(flJoin.status, 303);
  const guestCookie = flJoin.headers.getSetCookie().find((c) => c.startsWith('lw_guest='))!.split(';')[0]!;
  const fieldIdentity = await fetch(`${base}/api/auth/session`, { headers: { cookie: guestCookie } });
  assert.equal((await fieldIdentity.json() as { guest: { sessionRef?: string } }).guest.sessionRef, undefined);
  const formPath = flJoin.headers.get('location')!;
  const formHtml = await (await fetch(`${base}${formPath}`, { headers: { cookie: guestCookie, accept: 'text/html' } })).text();
  const responseTok = /name="response" value="([^"]+)"/.exec(formHtml)![1]!;
  const seenHeadline = /name="seen-headline" value="([^"]+)"/.exec(formHtml)![1]!;

  const fd = new FormData();
  fd.set('response', responseTok);
  fd.set('seen-headline', seenHeadline);
  fd.set('field-headline', 'Updated winter harbour');
  const submitRes = await fetch(`${base}${formPath}`, {
    method: 'POST',
    headers: { cookie: guestCookie, accept: 'text/html' },
    body: fd,
  });
  assert.equal(submitRes.status, 200);
  const receiptHtml = await submitRes.text();
  assert.match(receiptHtml, /Sent to Ada Ops for review\. The master document has not changed yet\./);
  assert.match(receiptHtml, /Item: Harbour notice/);
  assert.match(receiptHtml, /Submitted fields: Event headline/);
  assert.match(receiptHtml, /Receipt <span class="tag">[0-9a-f]{8}<\/span>/);
  assert.match(receiptHtml, /Make another update/);

  // Revoke the field-request link and verify returning guest sees 410 naming Ada Ops.
  await fetch(`${base}/api/v1/links/${fieldLink.id}/revoke`, { method: 'POST', headers: { cookie: ownerCookie } });
  const endedRes = await fetch(`${base}${formPath}`, { headers: { cookie: guestCookie, accept: 'text/html' } });
  assert.equal(endedRes.status, 410);
  const endedHtml = await endedRes.text();
  assert.match(endedHtml, /This request from Ada Ops has ended\. Ask Ada Ops for a new link\./);
  assert.doesNotMatch(endedHtml, /ada\.ops@harbour\.test/);

  // Direct unit check on ENDS.inviter attribution.
  const inviterEnd = linkEndHtml('inviter', { workspace: 'Harbour Studio', inviter: 'Ada Ops' });
  assert.match(inviterEnd, /Ask Ada Ops for a new link\./);
  assert.match(guestLandingHtml({
    workspace: 'Harbour Studio',
    inviter: 'Ada Ops',
    tool: 'Design',
    documentTitle: 'Harbour notice',
    fieldMode: 'live',
    expiresAt: '2027-01-02T00:00:00Z',
    now: Date.parse('2027-01-01T00:00:00Z'),
    action: '/l/x?s=y',
    password: false,
    signInHref: null,
  }), /Update the requested fields for Harbour notice\. Your changes update the shared document\./);
});

test('Order 4: fileless approvals, expired exportReview recovery, and catalog submission preview panel', async () => {
  const p = consolePage('#/approvals');
  p.w.fetch = async (path: string) => {
    if (path.endsWith('/expired-artifact')) {
      return { ok: false, status: 410, headers: new p.w.Headers() };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };

  const baseApproval = (over: Record<string, unknown>) => ({
    id: 'apr_test',
    subjectType: 'asset',
    subjectRef: 'tool:qr-code',
    title: 'Summit QR check',
    chainId: 'brand',
    chainName: 'Brand review',
    state: 'in_review',
    stepIndex: 0,
    stepCount: 1,
    stepName: 'Brand',
    stepRule: 'any',
    steps: [{ name: 'Brand', rule: 'any', groups: ['brand'] }],
    nominees: [],
    nomineeNames: [],
    actions: [],
    createdBy: 'u1',
    createdByName: 'Marketer',
    createdAt: '2026-12-18T10:00:00Z',
    mine: false,
    relation: 'inbox',
    ...over,
  });

  try {
    // 1. Fileless asset approval: non-primary Approve, prominent Request preview prefilling reason, and Open in Lolly link.
    const fileless = p.x.renderApprovalCard(baseApproval({ subjectType: 'asset', subjectRef: 'tool:qr-code' }), { actionable: true });
    p.main.append(fileless);
    assert.match(fileless.textContent, /No file is attached to this request\./);
    assert.match(fileless.textContent, /Approving signs off the request metadata without viewing a rendered file\./);
    const approveBtn = [...fileless.querySelectorAll('button')].find((b: any) => b.textContent === 'Approve');
    assert.equal(approveBtn.disabled, false);
    assert.equal(approveBtn.classList.contains('primary'), false, 'fileless Approve does not carry .primary');
    assert.equal(fileless.querySelector('a[href="/#/tool/qr-code"]')?.textContent, 'Open in Lolly');

    const reqPreviewBtn = [...fileless.querySelectorAll('button')].find((b: any) => b.textContent === 'Return for a preview');
    assert.ok(reqPreviewBtn);
    assert.equal(reqPreviewBtn.classList.contains('primary'), true);
    reqPreviewBtn.click();
    const reasonInput = fileless.querySelector('input.cmt');
    assert.match(fileless.textContent, /Rejecting closes this request/);
    assert.equal(reasonInput.value, 'Please attach a rendered preview file for visual sign-off.');
    assert.equal(p.w.document.activeElement, reasonInput);

    // 2. Expired exportReview (410): surfaces Request new preview + Open session in Lolly.
    const expiredCard = p.x.renderApprovalCard(baseApproval({
      subjectType: 'export-review',
      subjectRef: 'export-review:fp',
      exportReview: {
        apiVersion: 'work/export-review-v1',
        sha256: 'a'.repeat(64),
        size: 128,
        name: 'card.png',
        format: 'png',
        mediaType: 'image/png',
        preview: 'image',
        toolId: 'qr-code',
        toolVersion: '1.0.0',
        inputsDigest: 'b'.repeat(64),
        fingerprint: 'fp',
        origin: 'member-session',
        sessionId: 'ses_origin_42',
        frozenAt: '2026-12-18T00:00:00Z',
        artifactUrl: '/api/v1/approvals/apr_test/expired-artifact',
      },
    }), { actionable: true });
    p.main.append(expiredCard);
    await pause(30);
    const reqNewBtn = [...expiredCard.querySelectorAll('button')].find((b: any) => b.textContent === 'Return for a new preview');
    assert.ok(reqNewBtn, '410 rendition surfaces Request new preview');
    assert.equal(expiredCard.querySelector('a[href="/#/team/ses_origin_42"]')?.textContent, 'Open session in Lolly');
    reqNewBtn.click();
    assert.equal(expiredCard.querySelector('input.cmt')?.value, 'The attached preview file has expired; please send a fresh export for review.');

    // 3. Catalog asset submission (inst/...): shows preview panel + Assets link, never "No file is attached".
    const catCard = p.x.renderApprovalCard(baseApproval({ subjectType: 'asset', subjectRef: 'inst/hero-banner' }), { actionable: true });
    assert.doesNotMatch(catCard.textContent, /No file is attached/);
    assert.equal(catCard.querySelector('.appr-file-stage img')?.getAttribute('src'), '/api/v1/catalog/submissions/hero-banner/bytes');
    assert.equal(catCard.querySelector('a[href="#/catalog"]')?.textContent, 'Inspect submitted file in Assets');
  } finally {
    p.dom.window.close();
  }
});

test('Order 7: /api/workspace/mcp gives SERVICE_TOKEN_ON_WORKSPACE_MCP remedy for lwt_ tokens, and tokensView tests connections on click only', async () => {
  const wrongEndpoint = await fetch(`${base}/api/workspace/mcp`, {
    method: 'POST',
    headers: {
      authorization: 'Bearer lwt_wrong_endpoint_token',
      'content-type': 'application/json',
      origin: 'http://localhost',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  });
  assert.equal(wrongEndpoint.status, 401);
  const wrongBody = await wrongEndpoint.json() as { error: { code: string; message: string } };
  assert.equal(wrongBody.error.code, 'SERVICE_TOKEN_ON_WORKSPACE_MCP');
  assert.match(wrongBody.error.message, /\/api\/v1\/mcp/);
  assert.match(wrongBody.error.message, /lwa_/);

  // tokensView without token.manage explains owner/Permissions requirement.
  const deniedPage = consolePage('#/tokens');
  try {
    await tokensView(deniedPage.main, {
      el: deniedPage.x.el,
      field: deniedPage.x.field,
      can: () => false,
      refresh: () => {},
      api: async () => ({ tokens: [] }),
    });
    assert.match(deniedPage.main.textContent, /Choose how the agent connects/);
    assert.match(deniedPage.main.textContent, /Only an instance owner \(or a group granted token\.manage in Permissions\) can mint service tokens\./);
  } finally {
    deniedPage.dom.window.close();
  }

  // tokensView with token.manage: zero discovery calls until "Test this connection" is clicked, then verifies discovery + sample SVG render.
  const p = consolePage('#/tokens');
  const apiCalls: string[] = [];
  const fetchCalls: Array<{ path: string; auth?: string; method: string }> = [];
  const mintedSecret = 'lwt_test_connection_secret_123';
  p.w.fetch = async (path: string, init: any = {}) => {
    fetchCalls.push({ path, method: init.method ?? 'GET', auth: init.headers?.authorization });
    if (path === '/api/v1/discovery/me') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          principal: 'service-token',
          token: { scopes: ['render'] },
          can: { 'tool.use': true, 'export.server': true, 'catalog.read': false },
          render: { formats: ['svg', 'png'], hookedTools: false },
        }),
      };
    }
    if (path.startsWith('/api/v1/discovery/tools')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          tools: [
            { id: 'event-badge', name: 'Event badge', renderer: 'fast', formats: ['svg'], can: { render: true } },
          ],
        }),
      };
    }
    if (path === '/api/v1/render') {
      const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>';
      return {
        ok: true,
        status: 200,
        headers: new p.w.Headers({ 'content-type': 'image/svg+xml' }),
        arrayBuffer: async () => new TextEncoder().encode(svg).buffer,
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  try {
    await tokensView(p.main, {
      el: p.x.el,
      field: p.x.field,
      can: (action: string) => action === 'token.manage',
      refresh: () => {},
      api: async (path: string, options?: any) => {
        apiCalls.push(`${options?.method ?? 'GET'} ${path}`);
        if (options?.method === 'POST') return { token: mintedSecret };
        return { tokens: [], scopeVocabulary: { version: 1, scopes: [{ id: 'render', label: 'Render files', description: 'Make files.' }] } };
      },
    });
    assert.deepEqual(apiCalls, ['GET /api/v1/tokens']);
    assert.equal(fetchCalls.length, 0);

    p.main.querySelector('input').value = 'CI pipeline';
    p.main.querySelector('form').dispatchEvent(new p.w.Event('submit', { cancelable: true }));
    await pause(20);
    assert.equal(fetchCalls.length, 0, 'zero extra calls before Test this connection is clicked');
    assert.equal(p.main.querySelectorAll('textarea').length, 2, 'textarea count stays intact');

    const testBtn = [...p.main.querySelectorAll('button')].find((b: any) => b.textContent === 'Test this connection');
    assert.ok(testBtn);
    testBtn.click();
    await pause(30);

    assert.deepEqual(
      fetchCalls.map((c) => `${c.method} ${c.path}`),
      ['GET /api/v1/discovery/me', 'GET /api/v1/discovery/tools?limit=12', 'POST /api/v1/render'],
    );
    assert.ok(fetchCalls.every((c) => c.auth === `Bearer ${mintedSecret}`));
    assert.match(p.main.textContent, /Principal:\s*service-token/);
    assert.match(p.main.textContent, /Sample render verified:\s*event-badge \(SVG\) returned image\/svg\+xml, 64 bytes\./);

    const storeBtn = [...p.main.querySelectorAll('button')].find((b: any) => b.textContent === 'I have stored the token');
    storeBtn.click();
    assert.doesNotMatch(p.main.textContent, new RegExp(mintedSecret));
  } finally {
    p.dom.window.close();
  }
});
