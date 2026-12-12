// SPDX-License-Identifier: MPL-2.0
import { test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { applyFieldChanges, createFieldRequest, fieldValueStamp, prepareFieldChanges, requestFields } from '../server/src/links/design-fields.ts';
import { fieldImage } from '../server/src/links/field-form.ts';
import { guestLinkRole } from '../server/src/collab/guests.ts';
import type { LinkRecord } from '../server/src/links/sign.ts';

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
