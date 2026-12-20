// SPDX-License-Identifier: MPL-2.0
/**
 * Plan 88 contract tests: "Review the exact piece and keep the conversation open".
 *
 * Covers server state machine, HTTP routes, proof identity pinning, stale-approve
 * rejection (409), revision reassessment, anchored feedback, policy-only decisions,
 * deduplication, revoked reviewers, older-client capability guard, and the focused
 * console/review-conversation.js UI module (Previous/Current comparison, touch swipe,
 * muted motion, offline handling, and queue-position restoration).
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { createHash, webcrypto } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../server/src/api/app.ts';
import { createMemoryBlobStore } from '../server/src/blobs/memory.ts';
import { parseConfig } from '../server/src/config/instance.ts';
import { createMemoryStore } from '../server/src/store/memory.ts';
import {
  formatAnchorLabel,
  hasReviewConversationCapability,
  isItemApprovable,
  nextOwnerLabel,
  renderReviewConversationCard,
  renderVersionComparison,
  restoreQueuePosition,
  saveQueuePosition,
} from '../console/review-conversation.js';

const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom');

const pause = (ms = 10) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// Valid minimal PNGs with distinct bytes & digests.
const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_V1 = Buffer.concat([PNG_HEADER, Buffer.from('summit-poster-v1-bytes')]);
const PNG_V2 = Buffer.concat([PNG_HEADER, Buffer.from('summit-poster-v2-revised-bytes')]);
const PNG_V3 = Buffer.concat([PNG_HEADER, Buffer.from('summit-poster-v3-final-bytes')]);
const sha256 = (buf: Buffer) => createHash('sha256').update(buf).digest('hex');

let pack: string;
let server: Server;
let base: string;
const store = createMemoryStore();
const blobs = createMemoryBlobStore();

let creatorCookie: string;
let brandCookie: string;
let brand2Cookie: string;
let legalCookie: string;
let ownerCookie: string;
let revokedCookie: string;

async function loginAs(email: string): Promise<string> {
  const res = await fetch(`${base}/api/auth/dev?email=${encodeURIComponent(email)}`, { redirect: 'manual' });
  assert.equal(res.status, 302, `dev login for ${email}`);
  return res.headers.getSetCookie().find((c) => c.startsWith('lw_session='))!.split(';')[0]!;
}

async function reqJson(cookie: string, method: string, path: string, body?: unknown): Promise<{ status: number; headers: Headers; body: any }> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      cookie,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, headers: res.headers, body: data };
}

async function uploadApprovalPng(cookie: string, bytes: Buffer, name: string) {
  const checksum = sha256(bytes);
  const init = await reqJson(cookie, 'POST', '/api/v1/uploads', {
    scope: 'approval-artifact',
    name,
    contentType: 'image/png',
    size: bytes.length,
    checksum,
    parts: [{ size: bytes.length, checksum }],
  });
  assert.equal(init.status, 201, `init upload: ${JSON.stringify(init.body)}`);
  const uploadId = init.body.upload.id as string;
  const putRes = await fetch(`${base}/api/v1/uploads/${encodeURIComponent(uploadId)}/parts/0`, {
    method: 'PUT',
    headers: { cookie, 'content-type': 'application/octet-stream' },
    body: bytes,
  });
  assert.equal(putRes.status, 204, 'upload part 0');
  const fin = await reqJson(cookie, 'POST', `/api/v1/uploads/${encodeURIComponent(uploadId)}/finalize`, {});
  assert.equal(fin.status, 200, `finalize upload: ${JSON.stringify(fin.body)}`);
  return { uploadId, checksum, toolId: 'poster-card', format: 'png', name };
}

before(async () => {
  pack = await mkdtemp(join(tmpdir(), 'lw-plan-88-'));
  const tool = {
    id: 'poster-card',
    name: 'Poster card',
    version: '1.0.0',
    engineVersion: '^1.0.0',
    status: 'official',
    render: { width: 800, height: 600, formats: ['png', 'svg'] },
    inputs: [{ id: 'headline', type: 'text', default: 'Summit 2026' }],
  };
  await mkdir(join(pack, 'tools', tool.id), { recursive: true });
  await writeFile(join(pack, 'tools', tool.id, 'tool.json'), JSON.stringify(tool));
  await writeFile(join(pack, 'tools', tool.id, 'template.html'), '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600"/>');
  await mkdir(join(pack, 'catalog', 'tools'), { recursive: true });
  await mkdir(join(pack, 'catalog', 'assets'), { recursive: true });
  await writeFile(join(pack, 'catalog', 'tools', 'index.json'), JSON.stringify({ version: 1, tools: [tool] }));
  await writeFile(join(pack, 'catalog', 'assets', 'index.json'), JSON.stringify({ assets: [] }));

  const config = parseConfig(JSON.stringify({
    instance: { name: 'Harbour Review', baseUrl: 'http://localhost', pack },
    rateLimit: { enabled: false },
    dev: {
      enabled: true,
      users: [
        { email: 'owner@harbour.test', name: 'Owen Owner', groups: ['owner'] },
        { email: 'creator@harbour.test', name: 'Clara Creator', groups: ['creators'] },
        { email: 'brand1@harbour.test', name: 'Bram Brand', groups: ['brand-review'] },
        { email: 'brand2@harbour.test', name: 'Bea Brand', groups: ['brand-review'] },
        { email: 'legal@harbour.test', name: 'Liam Legal', groups: ['legal-review'] },
        { email: 'revoked@harbour.test', name: 'Rory Revoked', groups: ['brand-review'] },
      ],
    },
  }));

  const app = buildApp({
    config,
    store,
    blobs,
    secrets: { session: 'plan-88-session-secret', link: 'plan-88-link-secret' },
  });

  server = createServer((req, res) => void app(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  base = `http://127.0.0.1:${addr.port}`;

  ownerCookie = await loginAs('owner@harbour.test');
  creatorCookie = await loginAs('creator@harbour.test');
  brandCookie = await loginAs('brand1@harbour.test');
  brand2Cookie = await loginAs('brand2@harbour.test');
  legalCookie = await loginAs('legal@harbour.test');
  revokedCookie = await loginAs('revoked@harbour.test');

  // Grant approval.act to reviewers and export.request to creator.
  for (const grant of [
    { principal: 'group:creators', action: 'export.request', resource: '*', effect: 'allow' as const },
    { principal: 'group:brand-review', action: 'approval.act', resource: '*', effect: 'allow' as const },
    { principal: 'group:legal-review', action: 'approval.act', resource: '*', effect: 'allow' as const },
  ]) {
    await store.putGrant(grant);
  }

  await store.putChain({
    id: 'single-brand',
    name: 'Brand review',
    steps: [{ name: 'Brand sign-off', approvers: { groups: ['brand-review'] }, rule: 'any' }],
    onReject: 'return-to-submitter',
  });
  await store.putChain({
    id: 'two-step',
    name: 'Brand then Legal',
    steps: [
      { name: 'Brand sign-off', approvers: { groups: ['brand-review'] }, rule: 'any' },
      { name: 'Legal sign-off', approvers: { groups: ['legal-review'] }, rule: 'any' },
    ],
    onReject: 'return-to-submitter',
  });
});

after(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (pack) await rm(pack, { recursive: true, force: true });
});

test('1. missing image -> Ask for preview (stays open!) -> revised replacement -> same thread + change summary -> approval', async () => {
  // Creator raises an asset approval without a visual preview.
  const created = await reqJson(creatorCookie, 'POST', '/api/v1/approvals', {
    subjectType: 'asset',
    subjectRef: 'poster-card/ses_summit_1',
    title: 'Summit 2026 Keynote Poster',
    objectName: 'Keynote Poster A2',
    destination: 'Summit web and print',
    dueAt: '2026-12-24T17:00:00Z',
    chainId: 'single-brand',
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.id as string;
  assert.equal(created.body.state, 'in_review');
  assert.equal(created.body.nextOwner, 'approver');
  assert.equal(created.body.approvable, true);
  assert.equal(created.body.subjectRevision, 1);
  assert.equal(created.body.objectName, 'Keynote Poster A2');
  assert.equal(created.body.destination, 'Summit web and print');
  assert.equal(created.body.dueAt, '2026-12-24T17:00:00.000Z');

  // Reviewer arrives by link (GET /api/v1/approvals/:id) and asks for preview -> stays OPEN!
  const direct = await reqJson(brandCookie, 'GET', `/api/v1/approvals/${id}`);
  assert.equal(direct.status, 200);
  assert.equal(direct.body.relation, 'inbox');

  const asked = await reqJson(brandCookie, 'POST', `/api/v1/approvals/${id}/act`, {
    action: 'request_proof',
    comment: 'Please attach the exported PNG preview before brand sign-off.',
    anchor: { kind: 'object', objectId: 'hero-poster', label: 'Hero frame' },
    subjectRevision: 1,
    idempotencyKey: 'proof-req-1',
  });
  assert.equal(asked.status, 200, JSON.stringify(asked.body));
  assert.equal(asked.body.id, id);
  assert.equal(asked.body.state, 'waiting_for_proof', 'Ask for preview must NOT close the request');
  assert.equal(asked.body.nextOwner, 'requester');
  assert.equal(asked.body.approvable, false);

  // Older-client guard: waiting_for_proof item is NOT returned in reviewer inbox!
  const olderInbox = await reqJson(brandCookie, 'GET', '/api/v1/approvals?inbox=1');
  assert.equal(olderInbox.status, 200);
  assert.equal(olderInbox.body.approvals.some((a: { id: string }) => a.id === id), false, 'older client inbox excludes waiting_for_proof');

  // Capability-aware reviewer sees it in waiting (never inbox).
  const withWaiting = await reqJson(brandCookie, 'GET', '/api/v1/approvals?includeWaiting=1');
  const waitingRow = withWaiting.body.approvals.find((a: { id: string }) => a.id === id);
  assert.ok(waitingRow);
  assert.equal(waitingRow.relation, 'waiting');
  assert.equal(waitingRow.approvable, false);

  // Attempting to approve while waiting_for_proof is rejected server-side with 409!
  const prematureApprove = await reqJson(brandCookie, 'POST', `/api/v1/approvals/${id}/act`, {
    action: 'approve',
    subjectRevision: 1,
  });
  assert.equal(prematureApprove.status, 409);
  assert.equal(prematureApprove.body.error.code, 'WAITING_FOR_PROOF');

  // Creator uploads PNG proof and submits replacement revision on the SAME open thread.
  const upload = await uploadApprovalPng(creatorCookie, PNG_V1, 'keynote-poster-v2.png');
  const revised = await reqJson(creatorCookie, 'POST', `/api/v1/approvals/${id}/revise`, {
    summary: 'Attached exported 800x600 PNG proof with updated keynote date.',
    changes: [
      { field: 'preview', label: 'Visual proof', before: null, after: 'keynote-poster-v2.png', kind: 'added' },
      { field: 'date', label: 'Event date', before: '20 Dec', after: '22 Dec', kind: 'changed' },
    ],
    exportReview: upload,
    idempotencyKey: 'revise-v2-key',
  });
  assert.equal(revised.status, 200, JSON.stringify(revised.body));
  assert.equal(revised.body.id, id, 'stays on the exact same thread');
  assert.equal(revised.body.state, 'in_review');
  assert.equal(revised.body.nextOwner, 'approver');
  assert.equal(revised.body.approvable, true);
  assert.equal(revised.body.subjectRevision, 2);
  assert.equal(revised.body.revisions.length, 2);
  assert.equal(revised.body.revisions[1].summary, 'Attached exported 800x600 PNG proof with updated keynote date.');
  assert.equal(revised.body.actions.some((a: { action: string }) => a.action === 'request_proof'), true, 'prior proof request preserved');

  // Offline retry with same idempotencyKey returns deduplicated without creating Rev 3.
  const retryRevise = await reqJson(creatorCookie, 'POST', `/api/v1/approvals/${id}/revise`, {
    summary: 'Attached exported 800x600 PNG proof with updated keynote date.',
    idempotencyKey: 'revise-v2-key',
  });
  assert.equal(retryRevise.status, 200);
  assert.equal(retryRevise.body.deduplicated, true);
  assert.equal(retryRevise.body.subjectRevision, 2);

  // Reviewer fetches Rev 2 proof, receives revision-pinned review token, and approves!
  const artRes = await fetch(`${base}/api/v1/approvals/${id}/artifact`, { headers: { cookie: brandCookie } });
  assert.equal(artRes.status, 200);
  const reviewToken = artRes.headers.get('x-lolly-review-token');
  assert.ok(reviewToken, 'review token issued for current revision');
  assert.equal(artRes.headers.get('x-lolly-subject-revision'), '2');

  const approved = await reqJson(brandCookie, 'POST', `/api/v1/approvals/${id}/act`, {
    action: 'approve',
    comment: 'Looks crisp and on-brand.',
    subjectRevision: 2,
    artifactFingerprint: revised.body.exportReview.fingerprint,
    reviewToken,
  });
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(approved.body.state, 'approved');
  assert.equal(approved.body.nextOwner, 'none');

  // Creator can now download the final approved proof bytes.
  const finalDownload = await fetch(`${base}/api/v1/approvals/${id}/artifact`, { headers: { cookie: creatorCookie } });
  assert.equal(finalDownload.status, 200);
  const finalBytes = Buffer.from(await finalDownload.arrayBuffer());
  assert.equal(sha256(finalBytes), sha256(PNG_V1));
});

test('2. simultaneous revision rejects stale approve (409) and older proof token is never valid for newer revision', async () => {
  const upload1 = await uploadApprovalPng(creatorCookie, PNG_V1, 'card-v1.png');
  const created = await reqJson(creatorCookie, 'POST', '/api/v1/approvals', {
    subjectType: 'export-review',
    title: 'Simultaneous revision test',
    chainId: 'single-brand',
    exportReview: upload1,
  });
  assert.equal(created.status, 201);
  const id = created.body.id as string;
  const fp1 = created.body.exportReview.fingerprint as string;

  // Reviewer loads Rev 1 proof and gets Rev 1 token.
  const rev1Art = await fetch(`${base}/api/v1/approvals/${id}/artifact`, { headers: { cookie: brandCookie } });
  assert.equal(rev1Art.status, 200);
  const token1 = rev1Art.headers.get('x-lolly-review-token')!;
  assert.ok(token1);

  // Creator simultaneously submits Rev 2 with a new PNG before reviewer clicks Approve.
  const upload2 = await uploadApprovalPng(creatorCookie, PNG_V2, 'card-v2.png');
  const rev2 = await reqJson(creatorCookie, 'POST', `/api/v1/approvals/${id}/revise`, {
    summary: 'Adjusted headline contrast in v2.',
    exportReview: upload2,
  });
  assert.equal(rev2.status, 200);
  const fp2 = rev2.body.exportReview.fingerprint as string;
  assert.notEqual(fp2, fp1);

  // Stale approve #1: Rev 1 subjectRevision -> 409 SUBJECT_REVISION_CHANGED.
  const staleByRev = await reqJson(brandCookie, 'POST', `/api/v1/approvals/${id}/act`, {
    action: 'approve',
    subjectRevision: 1,
    artifactFingerprint: fp1,
    reviewToken: token1,
  });
  assert.equal(staleByRev.status, 409);
  assert.equal(staleByRev.body.error.code, 'SUBJECT_REVISION_CHANGED');

  // Stale approve #2: Rev 1 fingerprint without subjectRevision -> 409 ARTIFACT_SUBJECT_CHANGED.
  const staleByFp = await reqJson(brandCookie, 'POST', `/api/v1/approvals/${id}/act`, {
    action: 'approve',
    artifactFingerprint: fp1,
    reviewToken: token1,
  });
  assert.equal(staleByFp.status, 409);
  assert.equal(staleByFp.body.error.code, 'ARTIFACT_SUBJECT_CHANGED');

  // Stale approve #3: Rev 2 fingerprint with Rev 1 review token -> 409 ARTIFACT_NOT_LOADED.
  const staleByToken = await reqJson(brandCookie, 'POST', `/api/v1/approvals/${id}/act`, {
    action: 'approve',
    subjectRevision: 2,
    artifactFingerprint: fp2,
    reviewToken: token1,
  });
  assert.equal(staleByToken.status, 409);
  assert.equal(staleByToken.body.error.code, 'ARTIFACT_NOT_LOADED');

  // Fetching Rev 1 for Previous/Current comparison streams Rev 1 bytes and NEVER issues a review token.
  const comparePrev = await fetch(`${base}/api/v1/approvals/${id}/artifact?revision=1`, { headers: { cookie: brandCookie } });
  assert.equal(comparePrev.status, 200);
  assert.equal(comparePrev.headers.get('x-lolly-review-token'), null, 'older revision never yields a review token');
  assert.equal(sha256(Buffer.from(await comparePrev.arrayBuffer())), sha256(PNG_V1));

  // Fetching Rev 2 yields a fresh token that approves cleanly.
  const compareCurr = await fetch(`${base}/api/v1/approvals/${id}/artifact?revision=2`, { headers: { cookie: brandCookie } });
  assert.equal(compareCurr.status, 200);
  const token2 = compareCurr.headers.get('x-lolly-review-token')!;
  assert.ok(token2);
  assert.equal(sha256(Buffer.from(await compareCurr.arrayBuffer())), sha256(PNG_V2));

  const ok = await reqJson(brandCookie, 'POST', `/api/v1/approvals/${id}/act`, {
    action: 'approve',
    subjectRevision: 2,
    artifactFingerprint: fp2,
    reviewToken: token2,
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.state, 'approved');
});

test('3. earlier approvals are reassessed on visual revision while preserving full decision history, and metadata-only preserves prior steps', async () => {
  const upload1 = await uploadApprovalPng(creatorCookie, PNG_V1, 'campaign-v1.png');
  const created = await reqJson(creatorCookie, 'POST', '/api/v1/approvals', {
    subjectType: 'export-review',
    title: 'Two-step campaign piece',
    chainId: 'two-step',
    exportReview: upload1,
  });
  assert.equal(created.status, 201);
  const id = created.body.id as string;

  // Step 0: Brand approves Rev 1 -> advances to Step 1 (Legal).
  const art1 = await fetch(`${base}/api/v1/approvals/${id}/artifact`, { headers: { cookie: brandCookie } });
  const tok1 = art1.headers.get('x-lolly-review-token')!;
  const step0Ok = await reqJson(brandCookie, 'POST', `/api/v1/approvals/${id}/act`, {
    action: 'approve',
    comment: 'Brand looks good on v1',
    subjectRevision: 1,
    artifactFingerprint: created.body.exportReview.fingerprint,
    reviewToken: tok1,
  });
  assert.equal(step0Ok.status, 200);
  assert.equal(step0Ok.body.state, 'in_review');
  assert.equal(step0Ok.body.stepIndex, 1);

  // Step 1: Legal requests changes (anchored to page 2) -> stays open in changes_requested.
  const reqChanges = await reqJson(legalCookie, 'POST', `/api/v1/approvals/${id}/act`, {
    action: 'request_changes',
    comment: 'Add trademark footnote on page 2.',
    anchor: { kind: 'page', page: 2, label: 'Footer' },
    subjectRevision: 1,
    artifactFingerprint: created.body.exportReview.fingerprint,
  });
  assert.equal(reqChanges.status, 200);
  assert.equal(reqChanges.body.state, 'changes_requested');
  assert.equal(reqChanges.body.nextOwner, 'requester');

  // Legal cannot approve while changes_requested -> 409.
  const blockedLegal = await reqJson(legalCookie, 'POST', `/api/v1/approvals/${id}/act`, {
    action: 'approve',
    subjectRevision: 1,
    artifactFingerprint: created.body.exportReview.fingerprint,
  });
  assert.equal(blockedLegal.status, 409);
  assert.equal(blockedLegal.body.error.code, 'CHANGES_REQUESTED');

  // Creator submits Rev 2 with new visual PNG -> earlier Brand approval is reassessed & reset to step 0!
  const upload2 = await uploadApprovalPng(creatorCookie, PNG_V2, 'campaign-v2.png');
  const rev2 = await reqJson(creatorCookie, 'POST', `/api/v1/approvals/${id}/revise`, {
    summary: 'Added trademark footnote on page 2.',
    scopeChanged: 'visual',
    exportReview: upload2,
  });
  assert.equal(rev2.status, 200);
  assert.equal(rev2.body.state, 'in_review');
  assert.equal(rev2.body.stepIndex, 0, 'visual change resets step back to Brand');
  assert.equal(rev2.body.validFromRevision, 2);
  assert.equal(rev2.body.revisions[1].reassessment.policy, 'reverify-all');
  assert.equal(rev2.body.revisions[1].reassessment.resetFromStep, 0);
  assert.equal(rev2.body.revisions[1].reassessment.invalidatedActors.length, 1);

  // Earlier Brand approval is preserved in history and marked superseded.
  const oldBrandApprove = rev2.body.actions.find((a: { action: string; subjectRevision?: number }) => a.action === 'approve' && (a.subjectRevision ?? 1) === 1);
  assert.ok(oldBrandApprove, 'earlier decision history preserved');
  assert.equal(oldBrandApprove.superseded, true);

  // Legal cannot jump ahead to approve while back at step 0.
  const legalTooEarly = await reqJson(legalCookie, 'POST', `/api/v1/approvals/${id}/act`, {
    action: 'approve',
    subjectRevision: 2,
    artifactFingerprint: rev2.body.exportReview.fingerprint,
    reviewToken: 'ignored',
  });
  assert.equal(legalTooEarly.status, 409); // review token not loaded or step ineligible

  // Brand approves Rev 2 -> advances to Legal (step 1).
  const art2Brand = await fetch(`${base}/api/v1/approvals/${id}/artifact`, { headers: { cookie: brandCookie } });
  const tok2Brand = art2Brand.headers.get('x-lolly-review-token')!;
  const brandV2 = await reqJson(brandCookie, 'POST', `/api/v1/approvals/${id}/act`, {
    action: 'approve',
    subjectRevision: 2,
    artifactFingerprint: rev2.body.exportReview.fingerprint,
    reviewToken: tok2Brand,
  });
  assert.equal(brandV2.status, 200);
  assert.equal(brandV2.body.stepIndex, 1);

  // Now test metadata-only revision on a non-visual two-step policy request preserves Step 0.
  const policyTwo = await reqJson(creatorCookie, 'POST', '/api/v1/approvals', {
    subjectType: 'config',
    subjectRef: 'policy/q4-partner-download',
    title: 'Q4 partner policy',
    approvalMode: 'policy-only',
    policyDecision: 'Permit EMEA partner downloads for Q4 campaign.',
    chainId: 'two-step',
  });
  assert.equal(policyTwo.status, 201);
  const pid = policyTwo.body.id as string;
  const pStep0 = await reqJson(brandCookie, 'POST', `/api/v1/approvals/${pid}/act`, { action: 'approve', subjectRevision: 1 });
  assert.equal(pStep0.status, 200);
  assert.equal(pStep0.body.stepIndex, 1);

  const metaRev = await reqJson(creatorCookie, 'POST', `/api/v1/approvals/${pid}/revise`, {
    summary: 'Clarified destination label.',
    destination: 'EMEA Partner Portal v2',
    scopeChanged: 'metadata',
  });
  assert.equal(metaRev.status, 200);
  assert.equal(metaRev.body.stepIndex, 1, 'metadata-only revision preserves completed step 0');
  assert.equal(metaRev.body.revisions[1].reassessment.policy, 'preserve-prior-steps');
  assert.deepEqual(metaRev.body.revisions[1].reassessment.preservedSteps, [0]);
});

test('4. revoked reviewer is rejected on act, comments, and remind, and receives no notifications', async () => {
  const created = await reqJson(creatorCookie, 'POST', '/api/v1/approvals', {
    subjectType: 'asset',
    subjectRef: 'poster-card/ses_revoke_test',
    title: 'Revoked reviewer guard',
    chainId: 'single-brand',
  });
  assert.equal(created.status, 201);
  const id = created.body.id as string;

  // Revoke Rory's access by disabling their account.
  const rory = (await store.listUsers()).find((u) => u.email === 'revoked@harbour.test')!;
  await store.setUserDisabled(rory.id, new Date().toISOString());

  assert.equal((await reqJson(revokedCookie, 'POST', `/api/v1/approvals/${id}/act`, { action: 'approve' })).status, 401);
  assert.equal((await reqJson(revokedCookie, 'POST', `/api/v1/approvals/${id}/act`, { action: 'request_proof' })).status, 401);
  assert.equal((await reqJson(revokedCookie, 'POST', `/api/v1/approvals/${id}/comments`, { body: 'Should fail' })).status, 401);
  assert.equal((await reqJson(revokedCookie, 'POST', `/api/v1/approvals/${id}/remind`, {})).status, 401);

  // Trigger revision notification and assert revoked reviewer is NOT in authorised notice audience.
  await reqJson(brandCookie, 'POST', `/api/v1/approvals/${id}/act`, { action: 'request_proof', comment: 'Need preview' });
  await reqJson(creatorCookie, 'POST', `/api/v1/approvals/${id}/revise`, { summary: 'Added preview ref', subjectRef: 'poster-card/ses_revoke_v2' });
  const revNotices = (await store.listMessages()).filter((m) => m.data?.['approvalId'] === id && m.data?.['subjectRevision'] === '2');
  assert.equal(revNotices.length, 1);
  assert.equal(revNotices[0]!.audience.users?.includes(rory.id) ?? false, false, 'revoked reviewer never receives notifications');
});

test('5. repeated proof request deduplication, reminder throttling, and Reject and close remains distinct', async () => {
  const created = await reqJson(creatorCookie, 'POST', '/api/v1/approvals', {
    subjectType: 'asset',
    subjectRef: 'poster-card/ses_dedupe',
    title: 'Deduplication check',
    chainId: 'single-brand',
  });
  assert.equal(created.status, 201);
  const id = created.body.id as string;

  const first = await reqJson(brandCookie, 'POST', `/api/v1/approvals/${id}/act`, {
    action: 'request_proof',
    comment: 'Please send preview',
  });
  assert.equal(first.status, 200);
  assert.equal(first.body.state, 'waiting_for_proof');
  assert.equal(first.body.deduplicated, undefined);

  const msgsAfterFirst = (await store.listMessages()).filter((m) => m.data?.['approvalId'] === id && m.data?.['state'] === 'waiting_for_proof');
  assert.equal(msgsAfterFirst.length, 1);

  // Second reviewer asks for proof again on the already-open waiting_for_proof thread -> deduplicated!
  const second = await reqJson(brand2Cookie, 'POST', `/api/v1/approvals/${id}/act`, {
    action: 'request_proof',
    comment: 'Also asking for preview',
  });
  assert.equal(second.status, 200);
  assert.equal(second.body.deduplicated, true);
  assert.equal(second.body.deduplicatedReason, 'already-waiting-for-proof');
  assert.equal(second.body.actions.filter((a: { action: string }) => a.action === 'request_proof').length, 1);

  const msgsAfterSecond = (await store.listMessages()).filter((m) => m.data?.['approvalId'] === id && m.data?.['state'] === 'waiting_for_proof');
  assert.equal(msgsAfterSecond.length, 1, 'no duplicate waiting notice created');

  // Reminder throttling: first remind sends, immediate repeat deduplicates.
  const rem1 = await reqJson(brandCookie, 'POST', `/api/v1/approvals/${id}/remind`, {});
  assert.equal(rem1.status, 200);
  assert.equal(rem1.body.reminded, true);
  assert.equal(rem1.body.deduplicated, false);

  const rem2 = await reqJson(brand2Cookie, 'POST', `/api/v1/approvals/${id}/remind`, {});
  assert.equal(rem2.status, 200);
  assert.equal(rem2.body.reminded, false);
  assert.equal(rem2.body.deduplicated, true);

  // Reject and close permanently terminates the open conversation.
  const rejected = await reqJson(brandCookie, 'POST', `/api/v1/approvals/${id}/act`, {
    action: 'reject',
    comment: 'Campaign cancelled; closing request.',
  });
  assert.equal(rejected.status, 200);
  assert.equal(rejected.body.state, 'rejected');
  assert.equal(rejected.body.nextOwner, 'none');

  const afterCloseRevise = await reqJson(creatorCookie, 'POST', `/api/v1/approvals/${id}/revise`, { summary: 'Too late' });
  assert.equal(afterCloseRevise.status, 409);
  assert.equal(afterCloseRevise.body.error.code, 'TERMINAL');
});

test('6. policy-only non-visual approval and anchored feedback (object, page, time_range, general fallback)', async () => {
  const created = await reqJson(creatorCookie, 'POST', '/api/v1/approvals', {
    subjectType: 'config',
    subjectRef: 'policy/brand-exception-12',
    title: 'Allow partner co-branding exception',
    destination: 'DACH Partner Programme',
    approvalMode: 'policy-only',
    policyDecision: 'Approve temporary co-branding placement for Q1 partner event.',
    chainId: 'single-brand',
  });
  assert.equal(created.status, 201);
  const id = created.body.id as string;
  assert.equal(created.body.approvalMode, 'policy-only');
  assert.equal(created.body.policyDecision, 'Approve temporary co-branding placement for Q1 partner event.');

  // Anchored comments: object, page, time_range, and omitted (general fallback).
  const cObj = await reqJson(brandCookie, 'POST', `/api/v1/approvals/${id}/comments`, {
    body: 'Keep clearspace around partner mark.',
    anchor: { kind: 'object', objectId: 'partner-logo-slot', label: 'Partner logo' },
  });
  assert.equal(cObj.status, 201);
  assert.deepEqual(cObj.body.comment.anchor, { kind: 'object', objectId: 'partner-logo-slot', label: 'Partner logo' });

  const cPage = await reqJson(brandCookie, 'POST', `/api/v1/approvals/${id}/comments`, {
    body: 'Footnote required on page 3.',
    anchor: { kind: 'page', page: 3 },
  });
  assert.equal(cPage.status, 201);
  assert.deepEqual(cPage.body.comment.anchor, { kind: 'page', page: 3 });

  const cTime = await reqJson(brandCookie, 'POST', `/api/v1/approvals/${id}/comments`, {
    body: 'Hold end card slightly longer.',
    anchor: { kind: 'time_range', startMs: 2000, endMs: 5500, label: 'Outro' },
  });
  assert.equal(cTime.status, 201);
  assert.deepEqual(cTime.body.comment.anchor, { kind: 'time_range', startMs: 2000, endMs: 5500, label: 'Outro' });

  const cGeneral = await reqJson(creatorCookie, 'POST', `/api/v1/approvals/${id}/comments`, {
    body: 'Acknowledged, applies across all channels.',
  });
  assert.equal(cGeneral.status, 201);
  assert.deepEqual(cGeneral.body.comment.anchor, { kind: 'general' });

  // Invalid anchors rejected with 400 INVALID_ANCHOR.
  assert.equal((await reqJson(brandCookie, 'POST', `/api/v1/approvals/${id}/comments`, { body: 'Bad', anchor: { kind: 'page', page: 0 } })).body.error.code, 'INVALID_ANCHOR');
  assert.equal((await reqJson(brandCookie, 'POST', `/api/v1/approvals/${id}/comments`, { body: 'Bad', anchor: { kind: 'time_range', startMs: 5000, endMs: 1000 } })).body.error.code, 'INVALID_ANCHOR');
  assert.equal((await reqJson(brandCookie, 'POST', `/api/v1/approvals/${id}/comments`, { body: 'Bad', anchor: { kind: 'object', objectId: '' } })).body.error.code, 'INVALID_ANCHOR');

  // Policy-only approval approves directly without demanding an image.
  const approved = await reqJson(brandCookie, 'POST', `/api/v1/approvals/${id}/act`, {
    action: 'approve',
    comment: 'Approved for Q1 event.',
  });
  assert.equal(approved.status, 200);
  assert.equal(approved.body.state, 'approved');
  assert.equal(approved.body.comments.length, 4);
});

test('7. additive capability discovery advertised on discovery, session, org-config, and approvals list', async () => {
  const disc = await (await fetch(`${base}/api/v1/discovery`)).json() as { reviewConversations?: { version: number; states: string[]; policyOnly: boolean } };
  assert.equal(disc.reviewConversations?.version, 1);
  assert.deepEqual(disc.reviewConversations?.states, ['waiting_for_proof', 'changes_requested']);
  assert.equal(disc.reviewConversations?.policyOnly, true);

  const sess = await reqJson(brandCookie, 'GET', '/api/auth/session');
  assert.equal(sess.status, 200);
  assert.equal(hasReviewConversationCapability(sess.body), true);

  const list = await reqJson(brandCookie, 'GET', '/api/v1/approvals');
  assert.equal(list.status, 200);
  assert.equal(hasReviewConversationCapability(list.body), true);

  const orgCfg = await reqJson(brandCookie, 'GET', '/api/v1/org-config');
  assert.equal(orgCfg.status, 200);
  assert.equal(hasReviewConversationCapability(orgCfg.body), true);
});

test('8. console/review-conversation.js: Previous/Current swipe + buttons, text diff, policy-only, offline preserve, and queue restoration', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'https://work.test/admin#/approvals' });
  const w = dom.window;
  Object.defineProperty(w, 'crypto', { value: webcrypto, configurable: true });
  const origURL = globalThis.URL;
  const origCrypto = globalThis.crypto;
  const origNav = globalThis.navigator;
  w.URL.createObjectURL = () => 'blob:mock-proof';
  w.URL.revokeObjectURL = () => {};

  try {
    // Anchor labels & approvable guard
    assert.equal(formatAnchorLabel({ kind: 'object', objectId: 'headline', label: 'Hero' }), 'Object: Hero (headline)');
    assert.equal(formatAnchorLabel({ kind: 'page', page: 2 }), 'Page 2');
    assert.equal(formatAnchorLabel({ kind: 'time_range', startMs: 2000, endMs: 5000 }), '0:02-0:05');
    assert.equal(formatAnchorLabel({ kind: 'general' }), 'General');
    assert.equal(isItemApprovable({ state: 'waiting_for_proof', approvable: false }), false);
    assert.equal(isItemApprovable({ state: 'changes_requested' }), false);
    assert.equal(isItemApprovable({ state: 'in_review' }), true);
    assert.equal(nextOwnerLabel({ state: 'waiting_for_proof' }), 'Next: Requester');
    assert.equal(nextOwnerLabel({ state: 'in_review' }), 'Next: Reviewer');

    // Queue position persistence and restoration
    const storageMap = new Map<string, string>();
    const fakeStorage = {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => { storageMap.set(k, v); },
      removeItem: (k: string) => { storageMap.delete(k); },
    };
    assert.equal(saveQueuePosition({ focusId: 'apr_42', scrollY: 480, filter: 'inbox' }, fakeStorage), true);
    const restored = restoreQueuePosition(fakeStorage);
    assert.equal(restored?.focusId, 'apr_42');
    assert.equal(restored?.scrollY, 480);
    assert.equal(restored?.filter, 'inbox');

    // Previous / Current version comparison with buttons + phone touch swipe + muted video + text diff
    const cmpApproval = {
      id: 'apr_cmp',
      title: 'Summit Motion Story',
      objectName: 'Summit Story 9:16',
      state: 'in_review',
      subjectRevision: 2,
      mine: false,
      revisions: [
        {
          revision: 1,
          at: '2026-12-19T10:00:00Z',
          by: 'u1',
          summary: 'Initial draft',
          changes: [],
          subjectRef: 'story/v1',
          title: 'Summit Motion Story',
          exportReview: {
            sha256: sha256(PNG_V1), size: PNG_V1.length, name: 'story-v1.mp4', format: 'mp4', preview: 'video',
            artifactUrl: '/api/v1/approvals/apr_cmp/artifact?revision=1',
          },
        },
        {
          revision: 2,
          at: '2026-12-20T10:00:00Z',
          by: 'u1',
          summary: 'Updated venue name and contrast.',
          changes: [{ field: 'venue', label: 'Venue', before: 'Hall A', after: 'Hall C' }],
          subjectRef: 'story/v2',
          title: 'Summit Motion Story',
          reassessment: { reason: 'Revision 2 replaced the visual proof; earlier approvals must review the new rendition.' },
          exportReview: {
            sha256: sha256(PNG_V2), size: PNG_V2.length, name: 'story-v2.mp4', format: 'mp4', preview: 'video',
            artifactUrl: '/api/v1/approvals/apr_cmp/artifact?revision=2',
          },
        },
      ],
    };

    const origCreateObjectURL = origURL.createObjectURL;
    (origURL as unknown as { createObjectURL: (b: unknown) => string }).createObjectURL = () => 'blob:video-proof';
    try {
      const cmp = renderVersionComparison(cmpApproval, {
        document: w.document,
        fetch: async (url: string) => {
          const bytes = url.includes('revision=1') ? PNG_V1 : PNG_V2;
          return {
            ok: true,
            status: 200,
            headers: new Headers(url.includes('revision=2') ? { 'x-lolly-review-token': 'tok-v2' } : {}),
            blob: async () => new Blob([bytes]),
          };
        },
      });
      assert.ok(cmp);
      await pause(30);
      assert.equal(cmp.getActive(), 'current');
      assert.match(cmp.element.textContent || '', /Updated venue name and contrast/);
      assert.match(cmp.element.textContent || '', /Venue: "Hall A" -> "Hall C"/);
      assert.match(cmp.element.textContent || '', /Revision 2 replaced the visual proof/);
      const video = cmp.element.querySelector('video') as { muted: boolean; hasAttribute(name: string): boolean } | null;
      assert.ok(video, 'renders video proof');
      assert.equal(video.muted, true, 'motion proof is muted by default');
      assert.equal(video.hasAttribute('autoplay'), false, 'motion proof never autoplays');

      // Click Previous button
      const prevBtn = cmp.element.querySelector('[data-compare="previous"]') as { click(): void; getAttribute(name: string): string | null };
      prevBtn.click();
      await pause(20);
      assert.equal(cmp.getActive(), 'previous');
      assert.equal(prevBtn.getAttribute('aria-pressed'), 'true');
      assert.match(cmp.element.textContent || '', /Viewing revision 1 \(earlier version\)/);

      // Swipe left on phone touch stage back to Current
      const stage = cmp.element.querySelector('.rv-compare-stage')!;
      const touchStart = new w.Event('touchstart');
      Object.defineProperty(touchStart, 'changedTouches', { value: [{ clientX: 200 }] });
      const touchEnd = new w.Event('touchend');
      Object.defineProperty(touchEnd, 'changedTouches', { value: [{ clientX: 120 }] });
      stage.dispatchEvent(touchStart);
      stage.dispatchEvent(touchEnd);
      await pause(20);
      assert.equal(cmp.getActive(), 'current');
    } finally {
      (origURL as unknown as { createObjectURL: typeof origCreateObjectURL }).createObjectURL = origCreateObjectURL;
    }

    // Card with missing preview shows distinct Ask for preview, Request changes, Approve, Reject and close
    const sent: Array<{ path: string; body: unknown }> = [];
    const missingCard = renderReviewConversationCard({
      id: 'apr_missing',
      title: 'Missing preview poster',
      objectName: 'Booth Banner 3m',
      destination: 'KubeCon Booth',
      dueAt: '2026-12-24T17:00:00Z',
      chainName: 'Brand review',
      createdBy: 'u1',
      createdByName: 'Clara Creator',
      createdAt: '2026-12-20T09:00:00Z',
      state: 'in_review',
      nextOwner: 'approver',
      approvable: true,
      subjectRevision: 1,
      approvalRevision: 0,
      approvalMode: 'visual',
      mine: false,
      actions: [],
      comments: [],
      revisions: [],
    }, {
      document: w.document,
      actionable: true,
      api: async (path: string, init: { body?: unknown }) => {
        sent.push({ path, body: init.body });
        return { state: 'waiting_for_proof' };
      },
    });
    assert.match(missingCard.textContent || '', /Booth Banner 3m/);
    assert.match(missingCard.textContent || '', /Destination: KubeCon Booth/);
    assert.match(missingCard.textContent || '', /No visual preview is attached yet/);
    const actionButtons = [...missingCard.querySelectorAll('[data-review-action]')].map((b: any) => b.textContent);
    assert.ok(actionButtons.includes('Approve'));
    assert.ok(actionButtons.includes('Ask for preview'));
    assert.ok(actionButtons.includes('Request changes'));
    assert.ok(actionButtons.includes('Reject and close'));

    // Click Ask for preview -> sends request_proof (NOT reject)
    (missingCard.querySelector('[data-review-action="request_proof"]') as { click(): void }).click();
    const sendProofBtn = [...missingCard.querySelectorAll('button')].find((b: any) => b.textContent === 'Send preview request') as { click(): void };
    assert.ok(sendProofBtn);
    sendProofBtn.click();
    await pause(15);
    assert.equal(sent.length, 1);
    assert.equal((sent[0]!.body as { action: string }).action, 'request_proof');

    // Offline submit preserves typed note and does not falsely promote state.
    const origNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', { value: { onLine: false }, configurable: true });
    try {
      const offlineCard = renderReviewConversationCard({
        id: 'apr_offline',
        title: 'Offline test',
        objectName: 'Offline Poster',
        chainName: 'Brand review',
        createdBy: 'u1',
        createdByName: 'Clara Creator',
        state: 'waiting_for_proof',
        nextOwner: 'requester',
        approvable: false,
        mine: true,
        actions: [],
        comments: [],
      }, {
        document: w.document,
        actionable: false,
        api: async () => { throw new Error('should not call api while offline'); },
      });
      const summaryField = offlineCard.querySelector('input[aria-label="Change summary"]') as { value: string };
      summaryField.value = 'Fixed typography spacing';
      (offlineCard.querySelector('[data-review-action="revise"]') as { click(): void }).click();
      await pause(10);
      assert.equal(summaryField.value, 'Fixed typography spacing', 'offline failure preserves user input');
      assert.match(offlineCard.textContent || '', /You are offline/);
    } finally {
      if (origNavigatorDesc) Object.defineProperty(globalThis, 'navigator', origNavigatorDesc);
    }

    // Policy-only card states decision cleanly without demanding an image
    const policyCard = renderReviewConversationCard({
      id: 'apr_policy',
      title: 'Policy exception',
      objectName: 'Partner Download Exception',
      chainName: 'Brand review',
      createdBy: 'u1',
      createdByName: 'Clara Creator',
      state: 'in_review',
      nextOwner: 'approver',
      approvable: true,
      approvalMode: 'policy-only',
      policyDecision: 'Allow co-branded brochure download for Q1.',
      mine: false,
      actions: [],
      comments: [],
    }, { document: w.document, actionable: true });
    assert.match(policyCard.textContent || '', /Policy decision \(no visual proof required\)/);
    assert.match(policyCard.textContent || '', /Allow co-branded brochure download for Q1\./);
    assert.equal(policyCard.querySelector('[data-review-action="request_proof"]'), null, 'policy-only approval does not demand a visual preview');

    // Keep references used
    assert.ok(origCrypto && origNav !== undefined);
  } finally {
    dom.window.close();
  }
});
