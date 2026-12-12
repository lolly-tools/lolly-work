import sharp from 'sharp';
import { esc, serverPage } from '../iam/activate-page.ts';
import { randomId, sha256Hex } from '../lib/crypto.ts';
import type { DesignFieldReply, SessionRecord } from '../store/types.ts';
import { FieldRequestError, fieldEngine, fieldImageFormats, fieldValueStamp, requestFields, type FieldRequest, type PhotoRule } from './design-fields.ts';

/** A form and its attachment fit the same four MiB request budget as a team save. */
const MAX_IMAGE = 2 * 1024 * 1024;
const MAX_PIXELS = 40_000_000;
const readable = (v: unknown): string => typeof v === 'string' ? v : '';
const hidden = (name: string, value: string): string => `<input type="hidden" name="${esc(name)}" value="${esc(value)}">`;
export const requestTitle = (s: SessionRecord): string => readable(s.meta.label).trim() || 'Shared design';

export async function fieldImage(file: File, rule: PhotoRule = {}) {
  if (file.size > MAX_IMAGE) throw new FieldRequestError(413, 'Choose an image under 2 MB.');
  try {
    const source = Buffer.from(await file.arrayBuffer());
    const image = sharp(source, { limitInputPixels: MAX_PIXELS, failOn: 'error' });
    const meta = await image.metadata();
    if (!meta.format || !fieldImageFormats(rule).includes(meta.format) || (meta.pages ?? 1) > 1) throw new FieldRequestError(400, 'Choose a still image in one of the allowed formats.');
    const { data, info } = await image.autoOrient().toBuffer({ resolveWithObject: true });
    if (info.width < (rule.minWidth ?? 0) || info.height < (rule.minHeight ?? 0)) throw new FieldRequestError(400, 'Choose an image large enough for this field.');
    if (data.length > MAX_IMAGE) throw new FieldRequestError(413, 'The decoded image is too large for this form.');
    return { source: 'remote', id: 'baked/' + sha256Hex(data), url: `data:image/${info.format};base64,${data.toString('base64')}`,
      type: 'raster', format: info.format, width: info.width, height: info.height, meta: { baked: true, name: file.name.slice(0, 150) } };
  } catch (error) {
    if (error instanceof FieldRequestError) throw error;
    throw new FieldRequestError(400, 'The image could not be read. Choose a PNG, JPEG or WebP file.');
  }
}

export async function fieldForm(workspace: string, session: SessionRecord, scope: FieldRequest, path: string, error = '') {
  const fields = await requestFields(session.inputs, scope);
  const draft = (await fieldEngine()).designSessionDraft(session.inputs);
  const controls = fields.map(({ id, input, value }) => {
    const name = esc('field-' + id), key = esc(id), label = esc(input.label || id);
    const limit = typeof input.maxLength === 'number' ? ` maxlength="${input.maxLength}"` : '';
    const required = input.required ? ' required' : '';
    let control: string;
    if (input.type === 'asset') {
      const preview = value ? `<img alt="Current ${label}" src="${esc(path + '/image/' + id)}" style="display:block;max-width:100%;max-height:180px;object-fit:contain;margin:6px 0;border-radius:var(--radius-sm)">` : '';
      const rule = draft?.inputs.find(field => field.input.id === id)?.image;
      const formats = fieldImageFormats(rule);
      const names = formats.map(format => format === 'webp' ? 'WebP' : format.toUpperCase());
      const allowed = new Intl.ListFormat('en', { type: 'disjunction' }).format(names);
      const minimum = [rule?.minWidth && `${rule.minWidth} px wide`, rule?.minHeight && `${rule.minHeight} px high`].filter(Boolean).join(' and ');
      control = `${preview}<input class="field" id="${key}" name="${name}" type="file" aria-describedby="${key}-hint" accept="${formats.map(f => 'image/' + f).join(',')}"${value ? '' : required}><small id="${key}-hint">${allowed}, up to 2 MB.${minimum ? ' At least ' + esc(minimum) + '.' : ''}</small>`;
    } else {
      control = input.type === 'longtext' ? `<textarea class="field" id="${key}" name="${name}"${limit}${required}>${esc(readable(value))}</textarea>`
        : `<input class="field" id="${key}" name="${name}" value="${esc(readable(value))}"${limit}${required}>`;
    }
    return `<p><label for="${key}">${label}</label>${control}${hidden('seen-' + id, fieldValueStamp(value))}</p>`;
  }).join('');
  const review = scope.mode === 'review';
  return serverPage(workspace, `<p>${review ? 'The designer will review your changes before they appear in the document.' : 'Saving updates the shared document.'}</p>
    ${error ? `<p role="alert">${esc(error)}</p>` : ''}<form class="stack" method="post" action="${esc(path)}" enctype="multipart/form-data">
    ${hidden('response', randomId())}${controls}<button class="primary" type="submit">${review ? 'Send for review' : 'Save changes'}</button></form>`, requestTitle(session));
}

export async function replyPage(workspace: string, session: SessionRecord, replies: DesignFieldReply[], path: string) {
  const preview = (value: unknown, src: string, label: string): string => typeof value === 'string' ? esc(value)
    : value ? `<img src="${esc(src)}" alt="${esc(label)}" style="max-width:100%;max-height:160px;object-fit:contain;border-radius:var(--radius-sm)">` : 'Empty';
  const items = await Promise.all(replies.map(async reply => {
    const fields = await requestFields(session.inputs, reply.payload.scope).catch(() => []);
    const current = Object.entries(reply.payload.before).every(([id, stamp]) => {
      const field = fields.find(f => f.id === id);
      return field && fieldValueStamp(field.value) === stamp;
    });
    const details = Object.entries(reply.payload.changes).map(([id, value]) => {
      const field = fields.find(f => f.id === id);
      const label = field?.input.label || id;
      const base = path + '/' + reply.id;
      const column = (title: string, html: string) => `<div><dt class="muted">${title}</dt><dd style="margin:4px 0;overflow-wrap:anywhere">${html}</dd></div>`;
      const previous = field ? column('In the document', preview(field.value, base + '/current/' + id, 'Current ' + label)) : '';
      const next = column('Proposed', preview(value, base + '/image/' + id, 'Proposed ' + label));
      return `<h3>${esc(label)}</h3><dl style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,10rem),1fr));gap:12px;margin:6px 0">${previous}${next}</dl>`;
    }).join('');
    return `<section class="card"><h2>${esc(reply.payload.name || 'Guest')}</h2>${details}
      ${current ? '' : '<p class="err">The saved fields changed after this response. Ask for an updated response.</p>'}
      <form class="row" method="post" action="${esc(path + '/' + reply.id)}">
      <button class="primary" name="decision" value="accept"${current ? '' : ' disabled'}>Accept changes</button> <button name="decision" value="decline">Decline</button></form></section>`;
  }));
  return serverPage(workspace, items.join('') || '<p>No changes are waiting for review.</p>', requestTitle(session));
}
