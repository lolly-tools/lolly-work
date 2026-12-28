// SPDX-License-Identifier: MPL-2.0
/** What the console shows a reviewer about a waiting delivery: the words, the picture,
 * the destination and the file, and a decision that names exactly those. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { deliveryReviewSection, renderReviewConversationCard } from '../console/review-conversation.js';
import { readConsoleSource } from './console-source.ts';

const { JSDOM } = createRequire(import.meta.url)('jsdom');
const pause = (ms = 10) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const review = (over: Record<string, unknown> = {}) => ({
  deliveryId: 'del_1', destinationId: 'community', destinationLabel: 'Community channel', name: 'Holiday card', format: 'png',
  contentType: 'image/png', size: 2048, sha256: 'ab'.repeat(32), digest: 'digest-1', fileUrl: '/api/v1/approvals/apr_1/delivery-file',
  post: { title: 'Launch', postCopy: 'First line\nSecond line', altText: 'A green square', hashtags: ['#launch'], utmUrl: 'https://example.com/launch', ctaLabel: 'Read more', aiGenerated: true },
  ...over,
});
const approval = (over: Record<string, unknown> = {}) => ({
  id: 'apr_1', subjectType: 'delivery', subjectRef: 'del_1', title: 'Deliver Holiday card to Community channel', chainId: 'brand', chainName: 'Brand', state: 'in_review',
  stepIndex: 0, stepCount: 1, stepName: 'Review', stepRule: 'any', steps: [{ name: 'Review', rule: 'any', groups: ['review'] }], nominees: [], nomineeNames: [],
  actions: [], comments: [], revisions: [], subjectRevision: 1, approvalRevision: 0, approvalMode: 'visual', approvable: true, nextOwner: 'approver',
  createdBy: 'u1', createdByName: 'Ana', createdAt: '2026-12-20T00:00:00Z', mine: false, relation: 'inbox', deliveryReview: review(), ...over,
});

function showsTheDelivery(node: any) {
  const words = node.querySelector('.cal-copy-preview');
  assert.equal(words.textContent, 'First line\nSecond line');
  assert.match(node.textContent, /#launch/);
  assert.match(node.textContent, /Alt text: A green square/);
  assert.match(node.textContent, /Link \(Read more\): https:\/\/example\.com\/launch/);
  assert.match(node.textContent, /labelled as made with AI/);
  assert.match(node.textContent, /Goes to Community channel/);
  assert.match(node.textContent, /PNG · Holiday card/);
  assert.equal(node.querySelector('.appr-file-stage img').getAttribute('src'), '/api/v1/approvals/apr_1/delivery-file');
  const link = [...node.querySelectorAll('a')].find((a: any) => a.textContent === 'Download the file') as any;
  assert.equal(link.getAttribute('href'), '/api/v1/approvals/apr_1/delivery-file');
}

test('the review conversation shows the delivery in place of a missing preview and sends its digest', async () => {
  const { window: w } = new JSDOM('<body></body>', { url: 'https://work.test/admin' });
  const sent: any[] = [];
  const card = renderReviewConversationCard(approval(), {
    document: w.document, actionable: true, api: async (_path: string, init: { body?: unknown }) => { sent.push(init.body); return {}; },
  });
  showsTheDelivery(card);
  assert.doesNotMatch(card.textContent, /No preview is attached yet/);
  assert.equal(card.querySelector('[data-review-action="request_proof"]'), null, 'the file to review is already here');
  card.querySelector('[data-review-action="approve"]').click();
  await pause();
  assert.equal(sent[0].deliveryDigest, 'digest-1');

  const unread = renderReviewConversationCard(approval({ deliveryReview: review({ post: undefined, postUnreadable: true }) }), { document: w.document, actionable: true, api: async () => ({}) });
  assert.match(unread.textContent, /text of this post could not be read/);
  assert.equal(unread.querySelector('[data-review-action="approve"]').disabled, true);

  const reply = renderReviewConversationCard(approval({ state: 'changes_requested', approvable: false, mine: true, nextOwner: 'requester' }), { document: w.document, actionable: false, api: async () => ({}) });
  assert.match(reply.textContent, /always sends the file and text it was made with/);
  assert.equal(reply.querySelector('input[type="file"]'), null);
  w.close();
});

test('the plain approval card shows the same delivery and sends its digest', async () => {
  const dom = new JSDOM('<div id="app"></div><div id="live"></div><div id="tip"></div>', { url: 'https://work.test/admin#/approvals', runScripts: 'outside-only' });
  const w = dom.window;
  w.matchMedia = () => ({ matches: false });
  w.HTMLElement.prototype.scrollIntoView = () => {};
  const sent: any[] = [];
  w.fetch = async (path: string, init: { body?: string } = {}) => {
    if (path.endsWith('/act')) sent.push(JSON.parse(init.body!));
    return { ok: true, status: 200, json: async () => ({}) };
  };
  w.deliveryReviewSection = deliveryReviewSection;
  w.eval(`${readConsoleSource().replace(/^import .*;$/gm, '').replace(/\nboot\(\);\s*$/, '')}; window.card = renderApprovalCard;`);
  const card = w.card(approval(), { actionable: true });
  showsTheDelivery(card);
  ([...card.querySelectorAll('button')].find((b: any) => b.textContent === 'Approve') as any).click();
  await pause();
  assert.equal(sent[0].deliveryDigest, 'digest-1');
  dom.window.close();
});
