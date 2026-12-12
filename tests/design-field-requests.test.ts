// SPDX-License-Identifier: MPL-2.0
import { test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { applyFieldChanges, createFieldRequest, fieldValueStamp, prepareFieldChanges, requestFields } from '../server/src/links/design-fields.ts';
import { fieldForm, fieldImage } from '../server/src/links/field-form.ts';
import { guestLinkRole } from '../server/src/collab/guests.ts';
import type { LinkRecord } from '../server/src/links/sign.ts';

import { stageFieldPhotos } from '../server/src/links/field-attachments.ts';
import { createMemoryStore } from '../server/src/store/memory.ts';
import { createMemoryBlobStore } from '../server/src/blobs/memory.ts';
import { parseConfig } from '../server/src/config/instance.ts';
import type { DesignFieldReply, SessionRecord, Store } from '../server/src/store/types.ts';
import { withFreshPostgres } from './pg-test-schema.ts';

const DESIGN = '@lolly/engine';
async function master() {
  const { newDesignToolDraft, designVariants, makeDesignInput } = await import(DESIGN);
  const boxes = [
    { id: 'board', kind: 'frame', x: 0, y: 0, w: 500, h: 300 },
    { id: 'text', kind: 'text', name: 'Headline', frame: 'board', text: 'Harbour', x: 10, y: 10, w: 200, h: 50 },
    { id: 'photo', kind: 'image', name: 'Photo', frame: 'board', image: { id: 'catalog/bird' }, x: 10, y: 70, w: 100, h: 80 },
  ];
  const draft = newDesignToolDraft(designVariants(boxes, 500, 300, '#fff'), 'Harbour');
  makeDesignInput(draft, 'text', 'text').input.id = 'headline';
  makeDesignInput(draft, 'photo', 'image').input.id = 'photo';
  return { boxes, __designTool: draft };
}

test('a field request grants only the saved rules the employee chose and no collaboration seat', async () => {
  const source = await master();
  const scope = await createFieldRequest(source, 'review', ['headline']);
  assert.deepEqual((await requestFields(source, scope)).map(f => f.id), ['headline']);
  assert.equal(guestLinkRole({ kind: 'guest-edit', target: { toolId: 'design', sessionId: 'ses_1', fieldRequest: scope } } as LinkRecord), null);
  await assert.rejects(createFieldRequest(source, 'live', ['missing']), /Choose editable/);
  await assert.rejects(createFieldRequest(source, 'other', ['headline']), /Choose how/);
  await assert.rejects(prepareFieldChanges(source, scope, { photo: {} }, {}), /does not include/);
  source.__designTool.inputs[0].input.label = 'Different field';
  await assert.rejects(requestFields(source, scope), /changed the field rules/);
});

test('applying a proposal preserves unrelated newer edits and refuses a newer headline', async () => {
  const source = await master();
  const scope = await createFieldRequest(source, 'review', ['headline', 'photo']);
  const patch = await prepareFieldChanges(source, scope, { headline: 'New harbour' }, { headline: fieldValueStamp('Harbour') });
  source.boxes[2]!.x = 54;
  const applied = await applyFieldChanges(source, scope, patch.changes, patch.before);
  assert.equal((applied.boxes as typeof source.boxes)[1]!.text, 'New harbour');
  assert.equal((applied.boxes as typeof source.boxes)[2]!.x, 54);
  assert.equal(source.boxes[1]!.text, 'Harbour');
  source.boxes[1]!.text = 'Later edit';
  await assert.rejects(applyFieldChanges(source, scope, patch.changes, patch.before), /changed after/);
  await assert.rejects(prepareFieldChanges(source, scope, { headline: 'Another' }, { headline: fieldValueStamp('Harbour') }), /changed/);
});

test('a replacement checks the actual picture dimensions and format', async () => {
  const bytes = await sharp({ create: { width: 80, height: 50, channels: 3, background: '#265744' } }).png().toBuffer();
  const file = new File([new Uint8Array(bytes)], 'Harbour.png', { type: 'image/png' });
  const photo = await fieldImage(file, { formats: ['png'], minWidth: 80 });
  assert.equal(photo.width, 80);
  assert.equal(photo.height, 50);
  assert.equal(photo.format, 'png');
  await assert.rejects(fieldImage(file, { minHeight: 51 }), /large enough/);
  await assert.rejects(fieldImage(file, { formats: ['jpeg'] }), /allowed formats/);
});

async function checkPhotoReceipt(store: Store) {
  const at = new Date().toISOString();
  const designer = await store.upsertUserBySub({ sub: 'artist', email: 'artist@example.invalid', groups: [], role: 'member' });
  const projectId = 'prj_poster';
  await store.putProject({ id: projectId, name: 'Studio', visibility: 'private', ownerId: designer.id, createdAt: at });
  const source = await master();
  source.__designTool.inputs[1].image = { formats: ['png'], minWidth: 40, minHeight: 25 };
  const session: SessionRecord = { id: 'ses_poster', projectId, toolId: 'design', toolVersion: '1.0.0', rev: 1, inputs: source, meta: { label: 'Poster' },
    createdBy: designer.id, updatedBy: designer.id, updatedAt: at };
  await store.putSession(session);
  const scope = await createFieldRequest(source, 'review', ['photo']);
  const html = await fieldForm('Studio', session, scope, '/form');
  assert.match(html, /accept="image\/png"/);
  assert.match(html, /At least 40 px wide and 25 px high/);
  const link = { id: 'link_guest', kind: 'guest-edit' as const, exp: Math.floor(Date.now()/1000) + 3600, createdAt: at, createdBy: designer.id, target: { sessionId: session.id, toolId: 'design', fieldRequest: scope } };
  await store.putLink(link);
  const bytes = await sharp({ create: { width: 80, height: 50, channels: 3, background: '#265744' } }).png().toBuffer();
  const photo = await fieldImage(new File([new Uint8Array(bytes)], 'Photo.png', { type: 'image/png' }));
  const reply: DesignFieldReply = { id: 'reply_photo', sessionId: session.id, linkId: link.id, createdAt: at, state: 'pending',
    payload: { name: 'Partner', scope, changes: { photo }, before: { photo: fieldValueStamp(source.boxes[2]!.image) } } };
  assert.equal(await store.putDesignFieldReply(reply), 'saved');
  const config = parseConfig(JSON.stringify({ dev: { enabled: true } }));
  const blobs = createMemoryBlobStore();
  const stage = () => stageFieldPhotos(config, store, blobs, designer, session, reply);
  const staged = await stage();
  assert.deepEqual(await stage(), staged);
  const file = staged.files[0]!;
  assert.match(file, /^fil_[a-zA-Z0-9_-]{22}$/);
  const inputs = await applyFieldChanges(source, scope, staged.changes, reply.payload.before);
  const next = { ...session, inputs, rev: 2 };
  const actor = 'user:' + designer.id;
  const fieldReply = { id: reply.id, files: staged.files, audit: { at, actor, action: 'session.update', subject: 'session:' + session.id } };
  assert.equal((await store.commitSessionRevision({ next, expectedRev: 1, actor, fieldReply: { ...fieldReply, files: [...staged.files, 'missing'] } })).committed, false);
  assert.equal((await store.getProjectFile(file))?.ready, false);
  assert.equal((await store.getSession(session.id))?.rev, 1);
  assert.equal((await store.getDesignFieldReply(reply.id))?.state, 'pending');
  const commit = () => store.commitSessionRevision({ next, expectedRev: 1, actor, fieldReply });
  assert.equal((await Promise.all([commit(), commit()])).filter(r => r.committed).length, 1);
  assert.equal((await store.getProjectFile(file))?.ready, true);
  assert.equal((await store.getDesignFieldReply(reply.id))?.state, 'applied');
  assert.deepEqual((await store.getDesignFieldReply(reply.id))?.payload.changes, {});
  assert.equal((await store.getSession(session.id))?.rev, 2);
}

test('a retried photo response publishes one browser-readable file with one revision', async () => {
  await checkPhotoReceipt(Object.assign(createMemoryStore(), { storageKind: 'postgres' as const }));
});
test('Postgres commits the photo and field response with the document revision', { skip: !process.env.LW_TEST_DATABASE_URL }, async () => {
  await withFreshPostgres(process.env.LW_TEST_DATABASE_URL!, checkPhotoReceipt);
});
