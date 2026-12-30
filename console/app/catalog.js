/** The catalog and its lifecycle. */
import { dayBound, localDateValue, zoneName } from '../lifecycle-dates.js';
import { audienceLabel, createAudienceFields } from '../share-audience.js';
import { createSubmitPanel } from '../catalog-submit.js';
import { createTagPanel } from '../catalog-tags.js';
import { api, el, fmtBytes, scrollIntoViewMotionSafe, toast, when } from './page.js';
import { canAction, navIcon, route, session } from '../app.js';
import { armConfirmButton, dataTable, errSpan, field, headingWithTip, numCell, whenCell } from './table.js';
import { ARTWORK_AUTOLOAD_BYTES } from './approvals.js';
import { copyButton } from './users.js';
import { invalidateCatalogAssetIndex, loadCatalogAssetIndex } from './theme-tokens.js';
import { activityHeader } from './charts.js';

// ── catalog lifecycle ───────────────────────────────────────────────────────
/** Reuses the shared .status dot styling: live green, revoked red; scheduled
 *  shares the amber 'expired' dot (both mean "not currently visible, for a
 *  date reason") — the word always disambiguates which one it is. */
function catalogStateChip(state) {
  const cls = state === 'live' ? 'live' : state === 'revoked' ? 'revoked' : 'expired';
  return el('span', { class: `status ${cls}` }, state);
}

// Image-ish formats we can paint straight into an <img>; everything else
// (tokens/json, fonts, octet-stream) falls back to the neutral placeholder.
export const CATALOG_IMG_FORMATS = new Set(['svg', 'png', 'jpg', 'jpeg', 'webp', 'gif', 'avif']);
// A served /catalog path stays as-is; a bare relative ref is rooted under
// /catalog/ (mirrors pickLogoFromIndex). Air-gap: only ever the instance's own
// gated /catalog/… paths, never a remote/upstream URL.
const catalogUrl = (u) => (typeof u === 'string' && u ? (u.startsWith('/') ? u : `/catalog/${u}`) : null);

/** Best-effort in-instance preview URL for an asset index entry (or the inspect
 *  detail — same shape): a provider thumbnail path, an entry-named preview, else
 *  the first image/svg format's own gated path. null → nothing paintable. */
export function catalogPreviewUrl(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const thumb = catalogUrl(entry.thumbnail) ?? catalogUrl(entry.preview);
  if (thumb) return thumb;
  // format may carry a density suffix (e.g. 'png@2x') — match on the base token.
  const baseFmt = (f) => String(f.format ?? '').toLowerCase().split('@')[0];
  const fmts = Array.isArray(entry.formats) ? entry.formats : [];
  const img = fmts.find((f) => f && CATALOG_IMG_FORMATS.has(baseFmt(f)) && f.url);
  return img ? catalogUrl(img.url) : null;
}

/** A square asset preview: a lazy <img> from the asset's own gated path when one
 *  exists, degrading to a neutral placeholder tile on none/onerror (air-gapped —
 *  no remote fetch). `onOpen` makes the tile a keyboard-reachable inspect trigger. */
function catalogThumb(entry, size, onOpen) {
  // A served entry lists format objects; the submissions view lists bare names.
  const first = entry?.formats?.[0];
  const label = (typeof first === 'string' ? first : first?.format) ?? entry?.contentType ?? '';
  const ph = () => el('span', { class: 'cat-thumb-ph', 'aria-hidden': 'true' },
    el('span', { class: 'cat-thumb-ext' }, (String(label).split('/').pop().split(/[@+;]/)[0] || '').slice(0, 4) || null));
  const box = el(onOpen ? 'button' : 'div', {
    class: `cat-thumb${onOpen ? ' cat-thumb--btn' : ''}`,
    style: `--cat-thumb:${size}px`,
    ...(onOpen ? { type: 'button', 'aria-label': `Inspect ${entry?.id ?? 'asset'}`, onclick: onOpen } : {}),
  });
  const url = catalogPreviewUrl(entry);
  if (!url) { box.append(ph()); return box; }
  const img = el('img', { class: 'cat-thumb-img', src: url, alt: '', loading: 'lazy', decoding: 'async' });
  img.addEventListener('error', () => { img.remove(); box.append(ph()); });
  box.append(img);
  return box;
}

/** The dates / Revoke lifecycle controls for one asset, shared by the
 *  catalog row and the inspect panel so the two surfaces can never drift — both
 *  PUT the same endpoint and re-render the whole view (route()) on success.
 *  Dates are whole days in the admin's own time zone (lifecycle-dates.js): an end
 *  date closes at the end of that day, not at the start of it in UTC. The inspect
 *  panel also offers a start date (`withStart`); the table row keeps one input.
 *  Returns { node, err } for the caller to place. */
function lifecycleControls(entry, { withStart = false } = {}) {
  if (!canAction('catalog.expire')) return { node: null, err: null };
  const err = errSpan();
  const fromInput = withStart ? el('input', { type: 'date', 'aria-label': `Start date for ${entry.id}`, value: localDateValue(entry.validFrom) }) : null;
  const dateInput = el('input', { type: 'date', 'aria-label': `End date for ${entry.id}`, value: localDateValue(entry.validUntil) });
  const setBtn = el('button', { onclick: async () => {
    const validFrom = fromInput ? dayBound(fromInput.value, 'start') : null;
    const validUntil = dayBound(dateInput.value, 'end');
    if (!validFrom && !validUntil) { err.textContent = withStart ? 'Pick a start or an end date first.' : 'Pick a date first.'; return; }
    if (validFrom && validUntil && validFrom > validUntil) { err.textContent = 'The end date is before the start date.'; return; }
    err.textContent = '';
    setBtn.disabled = true;
    try {
      await api(`/api/v1/catalog/lifecycle/${entry.id}`, { method: 'PUT', body: { ...(validFrom ? { validFrom } : {}), ...(validUntil ? { validUntil } : {}) } });
      route();
    } catch (e) { err.textContent = e.message; setBtn.disabled = false; }
  } }, withStart ? 'Set dates' : 'Set end date');
  const revokeBtn = armConfirmButton({ class: 'danger' }, 'Revoke', 'Really revoke?', async (disarm) => {
    err.textContent = '';
    revokeBtn.disabled = true;
    try {
      await api(`/api/v1/catalog/lifecycle/${entry.id}`, { method: 'PUT', body: { revoke: true } });
      route();
    } catch (e) { err.textContent = e.message; revokeBtn.disabled = false; disarm(); }
  });
  const zone = zoneName();
  if (!withStart) return { node: el('div', { class: 'lc-actions' }, dateInput, setBtn, revokeBtn), err };
  return {
    node: el('div', { class: 'stack' },
      el('div', { class: 'lc-actions lc-actions--dates' },
        el('label', {}, 'Starts ', fromInput), el('label', {}, 'Ends ', dateInput), setBtn, revokeBtn),
      zone ? el('p', { class: 'muted flush' }, `Whole days, ${zone} time.`) : null),
    err,
  };
}

/**
 * Controls for the org's own metadata fields (plans/31 section 4), built from
 * the DEFINITIONS the instance published: text, select, date and url each get
 * the control that kind deserves, and a required field is marked.
 *
 * One editor, two homes: the served-asset inspect panel and the submit review
 * queue. Its read() returns only what MOVED, because the server merges a sparse
 * patch onto the stored values - so re-sending an untouched field could only
 * ever be a way for two open panels to overwrite each other.
 */
function orgFieldEditor(defs, values) {
  const current = (id) => String(values?.[id] ?? '');
  const inputs = new Map();
  const rows = (defs ?? []).map((def) => {
    let control;
    if (def.kind === 'select') {
      control = el('select', {},
        el('option', { value: '' }, def.required ? 'Choose one' : '(none)'),
        ...(def.options ?? []).map((o) => el('option', { value: o }, o)));
      control.value = current(def.id);
    } else {
      control = el('input', {
        type: def.kind === 'date' ? 'date' : def.kind === 'url' ? 'url' : 'text',
        value: current(def.id),
        ...(def.kind === 'url' ? { placeholder: 'https://…' } : {}),
      });
    }
    inputs.set(def.id, control);
    return field(def.required ? `${def.label} (required)` : def.label, control);
  });
  return {
    node: rows.length ? el('div', { class: 'formrow' }, ...rows) : null,
    read() {
      const patch = {};
      for (const [id, control] of inputs) {
        const next = control.value.trim();
        if (next !== current(id)) patch[id] = next;
      }
      return patch;
    },
  };
}

/** The org's own metadata as read-only chips, for a caller who may look but not
 *  edit. Absent definitions render nothing at all. */
function orgFieldRows(defs, values) {
  const set = (defs ?? []).filter((d) => values?.[d.id]);
  if (!set.length) return el('span', { class: 'muted' }, 'none');
  return el('div', { class: 'chips' }, ...set.map((d) => el('span', { class: 'chip' }, `${d.label}: ${values[d.id]}`)));
}

/**
 * The review panel for one pending submission (plans/31 section 3): the preview
 * a reviewer decides on, the declared metadata as an editable form, and the
 * decision itself with its comment. It sits below the queue table exactly as
 * the asset inspect panel sits below the served-assets table, so the two
 * catalog surfaces read the same way.
 *
 * Approve saves a dirty form FIRST, then decides. A reviewer who fixes a
 * mistyped name and hits Approve means both, and losing the fix on the way to
 * publishing it would be the worst of the three possible behaviours; the edit
 * stays its own audited call either way.
 */
/** A template or user tool, in words: "Template for Design, 12 values". */
function dataSubmissionSummary(d) {
  const tool = d.toolName ? `${d.toolName} (${d.toolId})` : d.toolId;
  const what = d.kind === 'template' ? `Template for ${tool}` : `Tool built on ${tool}`;
  const values = `${d.valueCount} value${d.valueCount === 1 ? '' : 's'}`;
  const extra = d.undeclared ? `, ${d.undeclared} not declared by the tool` : '';
  return `${what}, ${values}${extra}`;
}

// Object URLs for the submission on screen, and the loads still under way. Both
// end when another submission opens or the panel closes: a pending load is
// aborted, and one that finishes anyway keeps nothing.
let submissionFileUrls = [];
let submissionLoads = [];
export const releaseSubmissionFiles = () => {
  for (const loading of submissionLoads) loading.abort();
  submissionLoads = [];
  for (const url of submissionFileUrls) URL.revokeObjectURL(url);
  submissionFileUrls = [];
};

// A submission whose bytes are not a picture is drawn as its placeholder, so the
// table does not fetch a whole video for an <img> that cannot draw one.
const submissionThumbEntry = (s) => (s.previewKind && s.previewKind !== 'image' ? { ...s, preview: null } : s);

// What the served bytes must be for each kind of stage. The bytes route answers
// with the type of what the asset holds now, which a later version can change,
// so the answer is checked rather than the type recorded at submission.
const SUBMISSION_STAGE_TYPES = { video: /^video\//i, audio: /^audio\//i, pdf: /^application\/pdf\s*(?:;|$)/i };

/**
 * What a reviewer sees of a submission's bytes: a video or audio player, or a
 * link that opens a PDF, the way an export review's file is shown. The console
 * plays media from blob: URLs only, so the bytes are fetched first, at once up to
 * the same size an export review loads by itself and on a click above that.
 * Null for a picture, which keeps its thumbnail, and for a file with no preview.
 *
 * A blob: URL opened in a tab has this origin and none of the bytes route's
 * sandbox, so only a real PDF is ever opened that way: the response must say
 * application/pdf, the bytes must open with %PDF-, and the blob is typed as a
 * PDF whatever the response said. Anything else, an SVG or HTML above all, gets
 * no link. A player only ever plays, so it needs the matching media type alone.
 */
function submissionStage(s) {
  const kind = s.previewKind === 'document' && /^application\/pdf\b/i.test(s.contentType ?? '') ? 'pdf' : s.previewKind;
  if (kind !== 'video' && kind !== 'audio' && kind !== 'pdf') return null;
  const stage = el('div', { class: 'appr-file-stage sub-file-stage' });
  const say = (text, role) => { stage.replaceChildren(el('p', { class: 'muted', ...(role ? { role } : {}) }, text)); };
  const label = `${kind === 'video' ? 'Video' : kind === 'audio' ? 'Sound' : 'PDF'} submitted as ${s.name ?? s.id}`;
  const changed = 'This file is no longer the kind it was submitted as, so the console does not show the file here. Download the file to check what it holds.';
  const load = async () => {
    const loading = new AbortController();
    submissionLoads.push(loading);
    say('Loading the file…', 'status');
    let res, blob;
    try {
      res = await fetch(s.preview, { signal: loading.signal });
      if (res.ok) blob = await res.blob();
    } catch {
      if (!loading.signal.aborted) say('The file could not be loaded. Reload to try again.', 'alert');
      return;
    }
    if (loading.signal.aborted) return;
    if (!res.ok) { say(res.status === 410 ? 'This file is no longer available.' : 'The file could not be loaded. Reload to try again.', 'alert'); return; }
    if (!SUBMISSION_STAGE_TYPES[kind].test(res.headers.get('content-type') ?? '')) { say(changed, 'alert'); return; }
    if (kind === 'pdf') {
      const head = new Uint8Array(await blob.slice(0, 5).arrayBuffer());
      if (loading.signal.aborted) return;
      if (String.fromCharCode(...head) !== '%PDF-') { say(changed, 'alert'); return; }
      blob = new Blob([blob], { type: 'application/pdf' });
    }
    const url = URL.createObjectURL(blob);
    submissionFileUrls.push(url);
    if (kind === 'pdf') stage.replaceChildren(el('a', { href: url, target: '_blank', rel: 'noopener', class: 'btn' }, 'Open the PDF in a new tab'));
    else stage.replaceChildren(el(kind, { src: url, controls: '', preload: 'metadata', 'aria-label': label }));
  };
  if (typeof s.size === 'number' && s.size > ARTWORK_AUTOLOAD_BYTES) {
    stage.replaceChildren(el('button', { class: 'btn', onclick: load }, `Load the file (${fmtBytes(s.size)})`));
  } else void load();
  return stage;
}

function renderSubmissionReview(s, host, opener, fieldDefs, collections = null) {
  releaseSubmissionFiles();
  const short = String(s.id).replace(/^inst\//, '');
  const err = errSpan();
  const mine = s.relation === 'mine';
  // Only a submission still waiting can be edited or decided. A settled one is
  // shown as the record it now is: the server refuses both, and offering a
  // control that always fails would be worse than not offering it.
  const pending = s.state === 'submitted';

  const nameInput = el('input', { type: 'text', value: s.name ?? '' });
  const typeInput = el('input', { type: 'text', value: s.type ?? '', ...(s.data ? { readonly: '', title: 'A template or user tool keeps its type' } : {}) });
  const tagsInput = el('input', { type: 'text', value: (s.tags ?? []).join(', ') });
  const descInput = el('input', { type: 'text', value: s.description ?? '' });
  const comment = el('input', { type: 'text', placeholder: 'Why (required to return)', 'aria-label': `Comment on ${s.name}` });
  const buttons = [];
  const busy = (on) => { for (const b of buttons) b.disabled = on; };

  // The org's own fields ride the SAME editor the served-asset panel uses and
  // the same overlay, so a reviewer files the asset under the org's taxonomy
  // before publishing it rather than in a second pass afterwards.
  const org = orgFieldEditor(fieldDefs, s.fields);

  // The collection it joins once approved (plan 299). Offered only to a
  // reviewer who may curate collections, and only while it waits.
  const collectionSel = collections && pending && !s.frozen
    ? el('select', { 'aria-label': `Collection for ${s.name}` },
        el('option', { value: '' }, 'No collection'),
        ...collections.map((c) => el('option', { value: c.id, ...(c.id === s.collectionId ? { selected: '' } : {}) }, c.name)))
    : null;

  const edited = () => {
    if (s.frozen) return {};
    const body = {};
    if (nameInput.value.trim() !== (s.name ?? '')) body.name = nameInput.value.trim();
    if (typeInput.value.trim() !== (s.type ?? '')) body.type = typeInput.value.trim();
    if (descInput.value.trim() !== (s.description ?? '')) body.description = descInput.value.trim();
    const tags = tagsInput.value.split(',').map((t) => t.trim()).filter(Boolean);
    if (tags.join(',') !== (s.tags ?? []).join(',')) body.tags = tags;
    const fields = org.read();
    if (Object.keys(fields).length) body.fields = fields;
    if (collectionSel && collectionSel.value !== (s.collectionId ?? '')) body.collectionId = collectionSel.value || null;
    return body;
  };
  const saveEdits = async () => {
    const body = edited();
    if (!Object.keys(body).length) return false;
    await api(`/api/v1/catalog/submissions/${short}`, { method: 'PATCH', body });
    return true;
  };

  const saveBtn = el('button', { onclick: async () => {
    err.textContent = '';
    busy(true);
    try {
      if (!(await saveEdits())) { err.textContent = 'Nothing changed yet.'; busy(false); return; }
      toast(`Updated ${nameInput.value.trim()}`);
      route();
    } catch (e) { err.textContent = e.message; busy(false); }
  } }, 'Save metadata');
  buttons.push(saveBtn);

  const act = async (action, disarm) => {
    if (action === 'reject' && !comment.value.trim()) { err.textContent = 'Say why before returning it.'; disarm?.(); return; }
    err.textContent = '';
    busy(true);
    try {
      if (action === 'approve') await saveEdits();
      await api(`/api/v1/catalog/submissions/${short}/act`, {
        method: 'POST',
        body: {
          action,
          comment: comment.value.trim() || undefined,
          ...(s.subjectRevision !== undefined ? { subjectRevision: s.subjectRevision } : {}),
          ...(s.approvalRevision !== undefined ? { approvalRevision: s.approvalRevision } : {}),
        },
      });
      toast(action === 'approve' ? `Published ${nameInput.value.trim()}` : `Returned ${nameInput.value.trim()}`);
      route();
    } catch (e) { err.textContent = e.message; busy(false); disarm?.(); }
  };
  const approve = el('button', { class: 'primary', onclick: () => act('approve') }, 'Approve');
  const rtn = armConfirmButton({ class: 'danger' }, 'Return', 'Really return?', (disarm) => act('reject', disarm));
  buttons.push(approve, rtn);

  const dims = s.width && s.height ? `${s.width} × ${s.height}` : null;
  const cell = (label, value) => value == null ? null
    : el('div', { class: 'idy' }, el('div', { class: 'idy-l' }, label), el('div', { class: 'idy-v' }, value));
  const heading = el('h2', { class: 'flush', tabindex: '-1' }, s.name ?? s.id);
  requestAnimationFrame(() => heading.focus()); // move focus into the opened panel

  return el('div', { class: 'card stack' },
    el('div', { class: 'list-bar' },
      heading,
      el('button', { onclick: () => { releaseSubmissionFiles(); host.replaceChildren(); opener?.focus?.(); } }, 'Close')),
    el('div', { class: 'cat-detail' },
      submissionStage(s) ?? catalogThumb(submissionThumbEntry(s), 120, null),
      el('div', { class: 'cat-detail-meta' },
        el('div', { class: 'idy-grid' },
          cell('Id', el('span', { class: 'mono' }, s.id)),
          cell('Submitted by', s.byName),
          s.sharing ? cell('Sharing audience', audienceLabel(s.sharing)) : null,
          s.variationOf ? cell('Variation of', `${s.variationOf.id}, version ${s.variationOf.version}`) : null,
          s.publication === 'direct' ? cell('Publication', 'Published with trusted contributor permission') : null,
          cell('Submitted', when(s.at)),
          cell('File', [s.contentType, dims, fmtBytes(s.size)].filter(Boolean).join(' · ')),
          s.data ? cell('What it is', dataSubmissionSummary(s.data)) : null,
          s.note ? cell('Note from the submitter', s.note) : null,
          s.joinedCollection ? cell('Collection', (collections ?? []).find((c) => c.id === s.joinedCollection)?.name ?? s.joinedCollection) : null,
          cell('Exposure', s.groups === '*' || !s.groups?.length ? 'every member' : s.groups.join(', ')),
          cell('Checksum', el('span', { class: 'mono trunc', title: s.checksum }, String(s.checksum ?? '').slice(0, 16)))))),
    el('div', { class: 'stack' },
      el('h3', { class: 'detail-h' }, 'Declared metadata'),
      pending && !s.frozen
        ? el('div', { class: 'stack' },
            el('p', { class: 'sub', style: 'margin:0 0 8px' },
              'Correct it before it is published - name, type, tags and description only. The bytes and the exposure the submitter chose are not editable here, and every change is audited with its before and after.'),
            el('div', { class: 'formrow' }, field('Name', nameInput), field('Type', typeInput)),
            el('div', { class: 'formrow' }, field('Tags (comma-separated)', tagsInput), field('Description', descInput)),
            collectionSel ? el('div', { class: 'formrow' }, field('Add to collection when approved', collectionSel)) : null,
            org.node ? el('h3', { class: 'detail-h' }, 'Org fields') : null,
            org.node,
            el('p', {}, saveBtn))
        : el('div', { class: 'stack' },
            el('p', { class: 'sub', style: 'margin:0 0 8px' },
              `${s.type ?? 'asset'}${s.description ? ` - ${s.description}` : ''}`),
            (s.tags ?? []).length
              ? el('div', { class: 'chips' }, ...s.tags.map((t) => el('span', { class: 'chip' }, t)))
              : el('span', { class: 'muted' }, 'no tags'),
            (fieldDefs ?? []).length ? orgFieldRows(fieldDefs, s.fields) : null)),
    el('div', { class: 'stack' },
      el('h3', { class: 'detail-h' }, 'Decision'),
      !pending
        ? el('p', { class: 'sub', style: 'margin:0' },
            s.withdrawn
              ? `Withdrawn by the submitter${s.decidedAt ? ` ${when(s.decidedAt)}` : ''}.`
              : `${s.state === 'live' ? 'Published' : 'Returned'}${s.decidedAt ? ` ${when(s.decidedAt)}` : ''}${s.decidedBy ? ` by ${s.decidedBy.replace(/^user:/, '')}` : ''}${s.comment ? `: “${s.comment}”` : '.'}`)
        : mine
          ? el('p', { class: 'sub', style: 'margin:0' }, s.frozen ? 'This request includes the file, details and sharing audience shown above. Withdraw it and submit a new request to make changes.' : 'This is your own submission, so someone on the review chain decides it. You can still correct its metadata while it waits.')
          : el('div', { class: 'stack' },
              el('p', { class: 'sub', style: 'margin:0 0 8px' },
                'Approving publishes the asset and mints its lifecycle row, so the expire and revoke controls work from that moment. Returning it sends your comment back to the submitter and the bytes never reach the feed.'),
              el('div', { class: 'formrow' }, field('Comment (required to return it)', comment)),
              el('div', { class: 'lc-actions' }, approve, rtn))),
    err);
}

/**
 * The submit review queue (plans/31 section 3). Rows are whatever the server
 * decides this caller may see: their own submissions plus the ones open on a
 * step their groups may act on. Returns null when there is nothing pending, or
 * when the route is not reachable for this caller, so the card simply does not
 * appear rather than showing an error nobody can act on.
 *
 * Approve/return go through the approvals engine server-side, so separation of
 * duties and step eligibility hold here exactly as they do in the Approvals
 * view - this is the ergonomic door, never a second rule set.
 */
async function submissionQueue() {
  const load = async (state) => {
    try {
      return (await api(`/api/v1/catalog/submissions${state ? `?state=${state}` : ''}`)).submissions ?? [];
    } catch { return null; }
  };
  releaseSubmissionFiles();
  const pending = await load('submitted');
  if (!pending?.length) return null;
  // The org's field DEFINITIONS, fetched once for the whole queue: an instance
  // that defines none gets the panel it had before.
  const fieldDefs = await api('/api/v1/catalog/fields').then((r) => r.fields ?? []).catch(() => []);
  // Collections a reviewer may add the asset to on approval (plan 299).
  const collections = canAction('catalog.collection.manage')
    ? await api('/api/v1/catalog/collections').then((r) => r.collections ?? []).catch(() => null)
    : null;

  const panelHost = el('div', { class: 'stack' });
  const open = (s, opener) => {
    panelHost.replaceChildren(renderSubmissionReview(s, panelHost, opener, fieldDefs, collections));
    scrollIntoViewMotionSafe(panelHost);
  };

  const rowFor = (s) => {
    const dims = s.width && s.height ? `${s.width} × ${s.height}` : null;
    const waiting = s.state === 'submitted';
    const openBtn = el('button', { ...(waiting && s.relation === 'inbox' ? { class: 'primary' } : {}), onclick: () => open(s, openBtn) },
      waiting && s.relation === 'inbox' ? 'Review' : 'View');
    return el('tr', {},
      el('td', {}, catalogThumb(submissionThumbEntry(s), 40, () => open(s, openBtn))),
      el('td', {}, s.name, el('div', { class: 'muted mono' }, s.id)),
      el('td', {}, s.byName, el('div', { class: 'muted' }, s.relation === 'mine' ? 'your submission' : 'waiting on you')),
      whenCell(s.at),
      el('td', { class: 'muted' }, s.data ? dataSubmissionSummary(s.data) : [s.contentType, dims, fmtBytes(s.size)].filter(Boolean).join(' · ')),
      el('td', {}, el('span', { class: `status ${s.state === 'live' ? 'live' : s.state === 'returned' ? 'revoked' : 'review'}` }, s.state === 'live' ? 'published' : s.withdrawn ? 'withdrawn' : s.state === 'returned' ? 'returned' : 'waiting on review')),
      el('td', {}, openBtn));
  };

  const table = (rows) => rows.length
    ? dataTable(
        [{ label: '', w: '52px', sort: false }, 'Asset', 'Submitted by', { label: 'Submitted', sort: 'date' },
          { label: 'File', sort: false }, 'State', { label: '', w: '1%', sort: false }],
        rows.map(rowFor), { csvName: 'submissions' })
    : el('p', { class: 'empty' }, 'No submissions in this state yet.');

  // Waiting-on-review is the list someone can act on, so it is what the card
  // opens with; the other states are here so a returned asset's comment and a
  // published one's provenance stay reachable without a trip to the audit log.
  const body = el('div', {}, table(pending));
  const stateSel = el('select', { 'aria-label': 'Which submissions to list' },
    el('option', { value: 'submitted' }, 'Waiting on review'),
    el('option', { value: 'returned' }, 'Returned'),
    el('option', { value: 'live' }, 'Published'),
    el('option', { value: '' }, 'All'));
  stateSel.onchange = async () => {
    stateSel.disabled = true;
    releaseSubmissionFiles();
    panelHost.replaceChildren();
    body.replaceChildren(table((await load(stateSel.value)) ?? []));
    stateSel.disabled = false;
  };

  return el('div', { class: 'card stack' },
    el('div', { class: 'list-bar' },
      headingWithTip('h2', `Submitted (${pending.length})`,
        'Assets members have submitted to this catalog. Nothing waiting on review is in the feed, servable or linkable yet. Review one to preview its bytes, correct its metadata and publish or return it.'),
      stateSel),
    body,
    panelHost);
}

function catalogRow(entry, onInspect) {
  const { node, err } = lifecycleControls(entry);
  const tagText = entry.tags.length ? entry.tags.join(', ') : '—';
  return el('tr', {},
    el('td', {}, catalogThumb(entry.asset, 40, () => onInspect(entry))),
    el('td', { class: 'mono', title: entry.id }, el('div', { class: 'cell-lines' }, el('span', { class: 'cat-asset-id' }, entry.id),
      entry.provider ? el('div', { class: 'muted' }, `via ${entry.provider}`) : null,
      el('div', {}, el('a', { class: 'link-btn', href: '#/catalog', onclick: (e) => { e.preventDefault(); onInspect(entry); } }, 'Inspect')))),
    el('td', {}, entry.type),
    el('td', { class: 'tags' }, el('span', { class: 'trunc', title: tagText }, tagText)),
    el('td', {}, catalogStateChip(entry.state)),
    whenCell(entry.validUntil),
    el('td', {}, node, err));
}

// Inspect panel: fetch the full detail (metadata + formats + lifecycle) for one
// asset and render a larger preview, attribution, tags and lifecycle controls.
function catalogContributionActions(detail, entry, host) {
  const id = detail.id ?? entry.id;
  const panelHost = el('div', { class: 'stack' });
  const buttons = [];
  if (canAction('catalog.submit')) buttons.push(el('button', { type: 'button', onclick: () => {
    const panel = createSubmitPanel({ el, field, toast, assets: [{ id, name: detail.name }], variationOf: id, sharing: detail.sharing,
      directPublish: canAction('catalog.submit.direct'), onClose: () => panelHost.replaceChildren(),
      onSubmitted: () => {} });
    panelHost.replaceChildren(panel.element);
    panel.focus();
  } }, 'Propose variation'));
  if (canAction('link.create')) buttons.push(el('button', { type: 'button', onclick: () => {
    const audience = createAudienceFields({ el, field, initial: detail.sharing, password: true });
    const error = el('p', { class: 'form-err', role: 'status' });
    const result = el('div', { role: 'status' });
    const send = el('button', { type: 'submit', class: 'primary' }, 'Create link');
    const form = el('form', { class: 'card stack' }, el('h3', {}, 'Share asset'),
      detail.sharing ? el('p', { class: 'sub' }, `Approved audience: ${audienceLabel(detail.sharing)}`) : null,
      audience.element, el('p', { class: 'sub' }, 'The link uses the workspace expiry policy. Revoking the asset also stops the link.'),
      send, error, result);
    form.addEventListener('submit', async event => {
      event.preventDefault(); error.textContent = ''; result.replaceChildren(); send.disabled = true;
      try {
        const link = await api('/api/v1/links', { method: 'POST', body: { kind: 'share', target: { assetId: id }, ...audience.read() } });
        result.replaceChildren(el('p', {}, el('a', { href: link.url, target: '_blank', rel: 'noopener' }, 'Open shared asset')), copyButton(() => link.url));
      } catch (e) { error.textContent = e.message; }
      finally { send.disabled = false; }
    });
    panelHost.replaceChildren(form);
  } }, 'Share asset'));
  return el('div', { class: 'stack' },
    detail.variationOf ? el('p', { class: 'sub' }, `Variation of ${detail.variationOf.id}, version ${detail.variationOf.version}. The original asset is unchanged.`) : null,
    el('div', { class: 'lc-actions' }, ...buttons), panelHost);
}

async function openCatalogInspect(entry, host) {
  const opener = document.activeElement; // restore focus here when the panel closes
  host.replaceChildren(el('div', { class: 'card' }, el('p', { class: 'sub flush' }, `Loading ${entry.id}…`)));
  scrollIntoViewMotionSafe(host);
  let detail;
  try {
    detail = await api(`/api/v1/catalog/assets/${entry.id}`);
  } catch (e) {
    host.replaceChildren(el('div', { class: 'card stack' },
      el('div', { class: 'list-bar' },
        el('h2', { class: 'flush' }, entry.id),
        el('button', { onclick: () => { host.replaceChildren(); opener?.focus?.(); } }, 'Close')),
      el('p', { class: 'sub' }, 'Couldn’t load this asset’s details.'),
      el('p', {}, el('button', { class: 'primary', onclick: () => openCatalogInspect(entry, host) }, 'Try again')),
      el('p', { class: 'muted mono', style: 'margin-top:8px;font-size:12px' }, e.message || '')));
    return;
  }
  // Byte history (plans/31 section 6), for instance-owned assets only - a pack
  // file and a federated asset are versioned where they live. A failure here
  // never costs the panel: the rest of the detail still renders.
  let history = null;
  if (String(detail.id ?? entry.id).startsWith('inst/')) {
    try { history = await api(`/api/v1/catalog/assets/${entry.id}/versions`); } catch { history = null; }
  }
  host.replaceChildren(renderCatalogDetail(detail, entry, host, opener, history));
}

/**
 * The version history of one instance asset (plans/31 section 6): what it has
 * served, what it serves now, and the two moves that change it.
 *
 * Rollback points the head at a version that already exists - nothing is copied
 * and nothing is deleted, so it is itself reversible - and deleting a version
 * is refused for the head (roll back first) and for a held asset (a hold only
 * ever preserves availability). Read-only for a caller without catalog.edit,
 * because the history is worth seeing even where it cannot be moved.
 */
function catalogVersionsPanel(detail, entry, host, history) {
  if (!history || !Array.isArray(history.versions) || history.versions.length < 1) return null;
  const id = detail.id ?? entry.id;
  const err = errSpan();
  const act = async (label, fn) => {
    err.textContent = '';
    try {
      await fn();
      toast(label);
      openCatalogInspect(entry, host);
    } catch (e) { err.textContent = e.message; }
  };

  const rows = history.versions.map((v) => {
    const controls = [];
    if (detail.canEdit && !v.head) {
      controls.push(el('button', { onclick: () => act(`${id} now serves version ${v.version}`,
        () => api(`/api/v1/catalog/assets/${id}/head`, { method: 'PUT', body: { version: v.version } })) }, 'Serve this'));
      controls.push(el('button', { onclick: () => act(`Deleted version ${v.version}`,
        () => api(`/api/v1/catalog/assets/${id}/versions/${v.version}`, { method: 'DELETE' })) }, 'Delete'));
    }
    return el('tr', {},
      el('td', { class: 'mono' }, `v${v.version}`, v.head ? el('span', { class: 'chip', style: 'margin-left:6px' }, 'serving') : null),
      whenCell(v.at),
      el('td', { class: 'muted mono' }, String(v.by ?? '').replace(/^user:/, '')),
      el('td', {}, fmtBytes(v.size) || '—'),
      el('td', {}, v.note ?? el('span', { class: 'muted' }, '—')),
      el('td', {}, ...controls));
  });

  return el('div', { class: 'stack' },
    headingWithTip('h3', 'Versions',
      `The id and its URL never change; the bytes behind them do. ${history.keep
        ? `This deployment keeps ${history.keep} versions per asset.`
        : 'This deployment keeps every version.'} A hold refuses deletion, and the served version is never deletable.`,
      { class: 'detail-h' }),
    el('table', { class: 'tbl' },
      el('thead', {}, el('tr', {},
        el('th', {}, 'Version'), el('th', {}, 'When'), el('th', {}, 'By'),
        el('th', {}, 'Size'), el('th', {}, 'Note'), el('th', {}, ''))),
      el('tbody', {}, ...rows)),
    err);
}

/**
 * The metadata editor in the inspect panel (plans/31 section 4). Two halves,
 * one Save, and the halves have different reach on purpose: the org's own
 * fields apply to ANY asset (pack, federated or instance-owned), while name,
 * description and tags are offered only for an `inst/*` asset, because a
 * federated asset keeps its upstream name and a pack asset is a file on disk.
 *
 * Renders read-only for a caller without `catalog.edit`, and renders nothing at
 * all when there is neither a definition to fill in nor an editable record -
 * an instance that has defined no fields sees the panel it had before.
 */
function catalogMetaEditor(detail, entry, host) {
  const id = detail.id ?? entry.id;
  const defs = detail.fieldDefs ?? [];
  const own = String(id).startsWith('inst/');
  const values = detail.fields ?? {};
  if (!defs.length && !own) return null;
  if (!detail.canEdit) {
    return defs.length
      ? el('div', { class: 'stack' }, el('h3', { class: 'detail-h' }, 'Org fields'), orgFieldRows(defs, values))
      : null;
  }

  const err = errSpan();
  const org = orgFieldEditor(defs, values);
  const nameInput = el('input', { type: 'text', value: detail.name ?? '' });
  const descInput = el('input', { type: 'text', value: detail.description ?? '' });
  const tagsInput = el('input', { type: 'text', value: (Array.isArray(detail.tags) ? detail.tags : []).join(', ') });
  // Supersession (plans/31 section 6) is offered for ANY asset, because it
  // names a successor id rather than editing a record this deployment owns.
  const replacedInput = el('input', { type: 'text', value: detail.replacedBy ?? '', placeholder: 'inst/… (leave empty for none)' });

  const saveBtn = el('button', { onclick: async () => {
    err.textContent = '';
    saveBtn.disabled = true;
    const body = {};
    if (own) {
      if (nameInput.value.trim() !== (detail.name ?? '')) body.name = nameInput.value.trim();
      if (descInput.value.trim() !== (detail.description ?? '')) body.description = descInput.value.trim();
      const tags = tagsInput.value.split(',').map((t) => t.trim()).filter(Boolean);
      if (tags.join(',') !== (Array.isArray(detail.tags) ? detail.tags : []).join(',')) body.tags = tags;
    }
    const fields = org.read();
    if (Object.keys(fields).length) body.fields = fields;
    if (replacedInput.value.trim() !== (detail.replacedBy ?? '')) body.replacedBy = replacedInput.value.trim() || null;
    if (!Object.keys(body).length) { err.textContent = 'Nothing changed yet.'; saveBtn.disabled = false; return; }
    try {
      await api(`/api/v1/catalog/assets/${id}/meta`, { method: 'PUT', body });
      toast(`Updated ${detail.name ?? id}`);
      openCatalogInspect(entry, host); // re-read, so the panel shows what was stored
    } catch (e) { err.textContent = e.message; saveBtn.disabled = false; }
  } }, 'Save metadata');

  return el('div', { class: 'stack' },
    headingWithTip('h3', own ? 'Metadata' : 'Org fields',
      own
        ? 'This deployment owns these bytes, so its name, description and tags are editable here alongside the org fields. Every change is audited with its before and after.'
        : 'The org fields apply to any asset. The name and tags come from the source and stay there - this deployment does not own that record.',
      { class: 'detail-h' }),
    own ? el('div', { class: 'formrow' }, field('Name', nameInput), field('Tags (comma-separated)', tagsInput)) : null,
    own ? el('div', { class: 'formrow' }, field('Description', descInput)) : null,
    org.node,
    el('div', { class: 'formrow' },
      field('Replaced by (asset id)', replacedInput,
        'Naming a replacement retires this asset in favour of that one for anything that reads the catalog. It is advice, not a takedown: the asset keeps serving until its lifecycle says otherwise.')),
    el('p', {}, saveBtn),
    err);
}

// The asset page's Licence row (plans/82 M4): the licence this file records,
// where the answer comes from (its own record, your licence record or a mark,
// with who stated it and when), and the controls to record a licence or mark
// the file. Shown to catalog.edit only; the record is your own statement and
// Lolly does not check it.
function catalogLicenceSection(id) {
  if (!(session?.console?.actions ?? []).includes('catalog.edit')) return null;
  const host = el('div', { class: 'stack' }, el('h3', { class: 'detail-h' }, 'Licence'), el('p', { class: 'muted' }, 'Loading…'));
  const draw = async () => {
    let a;
    try { a = await api(`/api/v1/catalog/rights/asset?${new URLSearchParams({ id })}`); }
    catch (e) { host.replaceChildren(el('h3', { class: 'detail-h' }, 'Licence'), el('p', { class: 'form-err' }, e.message)); return; }
    const err = errSpan();
    const reads = a.reads;
    const readsLine = reads.exempt ? 'Always reaches partners: part of the design system or published by your team.'
      : reads.travels ? `${reads.licence}. May reach partners.`
      : `${reads.licence || 'Licence not recorded'}. Held back from partners once the gate is on: ${reads.conditions?.length ? `conditions recorded, not yet interpreted (${reads.conditions.join(', ')})` : reads.detail ?? reads.reason}.`;
    const from = a.source === 'own' ? `Recorded on the file itself: ${a.declared}.`
      : a.source === 'licence-record' ? a.licence.statement
      : a.source === 'mark' ? `${a.mark.statement} Inherited from ${a.mark.scope.startsWith('asset:') ? 'this file' : a.mark.scope.replace(/^folder:/, 'folder ').replace(/^provider:/, 'source ').replace(/^prefix:/, 'ids starting ')}.`
      : 'Nothing recorded.';
    const controls = [];
    if (a.source === 'none' || a.source === 'licence-record') {
      const decl = el('input', { value: a.licence?.declaration ?? '', placeholder: 'CC-BY-NC-4.0', 'aria-label': 'Licence' });
      const credit = el('input', { value: a.licence?.attribution ?? '', placeholder: 'Photo by A. Person', 'aria-label': 'Credit' });
      const save = armConfirmButton({}, a.licence ? 'Change licence record' : 'Record licence', 'Record it as your own record of the licence?', async (disarm) => {
        try { await api('/api/v1/catalog/rights/licences', { method: 'PUT', body: { assetId: id, declaration: decl.value.trim(), ...(credit.value.trim() ? { attribution: credit.value.trim() } : {}) } }); toast('Licence recorded'); draw(); }
        catch (ex) { err.textContent = ex.message; disarm(); }
      });
      controls.push(el('details', { class: 'tbl' }, el('summary', {}, a.licence ? 'Change the licence record' : 'Record its licence'),
        el('div', { class: 'stack' }, el('div', { class: 'grant-fields' }, field('Licence', decl), field('Credit (optional)', credit)),
          el('p', { class: 'sub flush' }, 'Write the licence in the rights holder\u2019s own words. Lolly keeps your text and reads the licence with the same rules as everywhere else.'), el('p', {}, save))));
      if (a.licence) {
        controls.push(armConfirmButton({ class: 'danger' }, 'Remove licence record', 'Remove the record?', async (disarm) => {
          try { await api(`/api/v1/catalog/rights/licences?${new URLSearchParams({ assetId: id })}`, { method: 'DELETE' }); toast('Licence record removed'); draw(); }
          catch (ex) { err.textContent = ex.message; disarm(); }
        }));
      }
    }
    if (a.source === 'none') {
      const scope = el('select', { 'aria-label': 'Mark' }, ...a.markScopes.map((sc) => el('option', { value: sc }, sc.startsWith('asset:') ? 'This file' : sc.replace(/^folder:/, 'Its folder: ').replace(/^provider:/, 'Its whole source: ').replace(/^prefix:/, 'Every id starting '))));
      controls.push(el('div', { class: 'grant-fields' }, field('Mark as your own', scope), el('div', {}, armConfirmButton({}, 'Mark', 'Record it as your own statement?', async (disarm) => {
        try { await api('/api/v1/catalog/rights/marks', { method: 'PUT', body: { scope: scope.value } }); toast('Marked as your own'); draw(); }
        catch (ex) { err.textContent = ex.message; disarm(); }
      }))));
    }
    if (a.source === 'mark') {
      controls.push(armConfirmButton({ class: 'danger' }, 'Unmark', `Withdraw the mark on ${a.mark.scope}?`, async (disarm) => {
        try { await api(`/api/v1/catalog/rights/marks?${new URLSearchParams({ scope: a.mark.scope })}`, { method: 'DELETE' }); toast('Mark withdrawn'); draw(); }
        catch (ex) { err.textContent = ex.message; disarm(); }
      }));
    }
    host.replaceChildren(el('h3', { class: 'detail-h' }, 'Licence'), el('p', {}, readsLine), el('p', { class: 'sub flush' }, from), ...controls, err);
  };
  void draw();
  return host;
}

function renderCatalogDetail(detail, entry, host, opener, history) {
  const state = detail.state ?? entry.state;
  const lc = detail.lifecycle;
  const tags = Array.isArray(detail.tags) ? detail.tags : (entry.tags ?? []);
  const fmts = Array.isArray(detail.formats) ? detail.formats : [];
  const cell = (label, value) => value == null ? null
    : el('div', { class: 'idy' }, el('div', { class: 'idy-l' }, label), el('div', { class: 'idy-v' }, value));

  // Size: sum the per-format sizes the provider reported, else a top-level size.
  const summed = fmts.reduce((a, f) => a + (typeof f.size === 'number' ? f.size : 0), 0);
  const sizeText = fmtBytes(summed || (typeof detail.size === 'number' ? detail.size : NaN));
  const fmtList = fmts.length
    ? el('div', { class: 'chips' }, ...fmts.map((f) => {
        const bits = [String(f.format ?? '?')];
        const b = fmtBytes(typeof f.size === 'number' ? f.size : NaN);
        if (b) bits.push(b);
        return el('span', { class: 'chip', title: f.filename ?? f.url ?? '' }, bits.join(' · '));
      }))
    : null;

  const { node: lcNode, err: lcErr } = lifecycleControls({ ...entry, validFrom: lc?.validFrom ?? entry.validFrom, validUntil: lc?.validUntil ?? entry.validUntil }, { withStart: true });
  const metaSection = catalogMetaEditor(detail, entry, host);
  const versionsSection = catalogVersionsPanel(detail, entry, host, history);

  const heading = el('h2', { class: 'flush', tabindex: '-1' }, detail.name ?? detail.id ?? entry.id);
  requestAnimationFrame(() => heading.focus()); // move focus into the opened panel
  return el('div', { class: 'card stack' },
    el('div', { class: 'list-bar' },
      heading,
      el('button', { onclick: () => { host.replaceChildren(); opener?.focus?.(); } }, 'Close')),
    el('div', { class: 'cat-detail' },
      catalogThumb(detail, 120, null),
      el('div', { class: 'cat-detail-meta' },
        el('div', { class: 'idy-grid' },
          cell('Id', el('span', { class: 'mono' }, detail.id ?? entry.id)),
          cell('Type', detail.type ?? entry.type),
          cell('Provider', detail.provider ?? entry.provider ?? el('span', { class: 'muted' }, 'pack (local)')),
          cell('State', catalogStateChip(state)),
          cell('Expires', when(lc?.validUntil ?? entry.validUntil)),
          cell('Version', detail.version),
          cell('Size', sizeText),
          cell('Updated', detail.updatedAt ? when(detail.updatedAt) : null)))),
    detail.description ? el('p', { class: 'sub flush' }, detail.description) : null,
    el('div', { class: 'stack' },
      el('h3', { class: 'detail-h' }, 'Tags'),
      tags.length ? el('div', { class: 'chips' }, ...tags.map((t) => el('span', { class: 'chip' }, t))) : el('span', { class: 'muted' }, 'none')),
    metaSection,
    catalogLicenceSection(detail.id ?? entry.id),
    detail.replacedBy
      ? el('p', { class: 'sub flush' }, 'Replaced by ', el('span', { class: 'mono' }, detail.replacedBy))
      : null,
    fmtList ? el('div', { class: 'stack' }, el('h3', { class: 'detail-h' }, 'Formats'), fmtList) : null,
    catalogContributionActions(detail, entry, host),
    versionsSection,
    el('div', { class: 'stack' },
      el('h3', { class: 'detail-h' }, 'Lifecycle'),
      el('p', { class: 'sub', style: 'margin:0 0 8px' },
        lc
          ? `On expiry: ${lc.onExpiry ?? 'hide'}${lc.validFrom ? ` · valid from ${when(lc.validFrom)}` : ''}${lc.revokedAt ? ` · revoked ${when(lc.revokedAt)}` : ''}`
          : 'No lifecycle rule. This asset is live and served by default.'),
      lcNode, lcErr));
}

// Admins get the same filtered feed everyone else does — NOT an unfiltered
// view — merged with the lifecycle rows list (unfiltered by design: it's the
// admin management surface), so revoked/expired-and-hidden assets that the
// feed itself no longer serves still show up here with their state.
/**
 * Collections (plans/31 section 5): named, ORDERED, group-visible sets of
 * catalog assets, and the links that hand one to somebody outside the org.
 *
 * Returns null when this caller does not hold catalog.collection.manage, so the
 * card simply does not appear rather than showing an error nobody can act on -
 * the same shape the submit review queue uses.
 *
 * The editor is deliberately a list with up/down/remove rather than a
 * drag-and-drop canvas: the order IS the collection (a lookbook is a sequence),
 * and a control that works with a keyboard and a screen reader is worth more
 * here than one that looks like a design tool.
 */
async function collectionsCard(assetIndex) {
  let collections;
  try {
    collections = (await api('/api/v1/catalog/collections')).collections ?? [];
  } catch { return null; }
  // How many files of each a partner or a link holder gets with the licence gate on (plans/82 M4).
  const travel = new Map(((await api('/api/v1/catalog/rights/collections').catch(() => null))?.collections ?? []).map((c) => [c.id, c]));

  const known = (assetIndex.assets ?? []).map((a) => ({ id: a.id, name: a.name ?? a.id }));
  const nameOf = new Map(known.map((a) => [a.id, a.name]));
  const panelHost = el('div', { class: 'stack' });

  const groupsText = (c) => (!c.groups || c.groups === '*' ? 'everyone' : c.groups.join(', ') || 'no one');

  const rowFor = (c) => {
    const editBtn = el('button', { onclick: () => open(c, editBtn) }, 'Edit');
    return el('tr', {},
      el('td', {}, c.name, el('div', { class: 'muted mono' }, c.id)),
      numCell(c.members.length),
      el('td', {}, travel.has(c.id) ? `${travel.get(c.id).travel} of ${travel.get(c.id).files}` : ''),
      el('td', {}, groupsText(c)),
      el('td', { class: 'muted mono' }, (c.curator ?? '').replace(/^user:/, '')),
      whenCell(c.updatedAt),
      el('td', {}, editBtn));
  };

  const open = (c, opener) => {
    panelHost.replaceChildren(renderCollectionEditor(c, known, nameOf, panelHost, opener));
    scrollIntoViewMotionSafe(panelHost);
  };

  const newBtn = el('button', { class: 'primary', onclick: () => open(null, newBtn) }, 'New collection');

  return el('div', { class: 'card stack' },
    el('div', { class: 'list-bar' },
      headingWithTip('h2', `Collections (${collections.length})`,
        'Named, ordered sets of assets, visible to the groups you name. A collection link gives someone outside the org a page listing that set and a download-all, and nothing else: no search, no browsing past the set, no sign-up. Every asset is re-checked against its lifecycle each time the link is opened.'),
      newBtn),
    collections.length
      ? dataTable(
          ['Collection', { label: 'Assets', num: true }, { label: 'Travel', sort: false }, 'Visible to', 'Curator', { label: 'Updated', sort: 'date' }, { label: '', w: '1%', sort: false }],
          collections.map(rowFor), { csvName: 'collections' })
      : el('p', { class: 'empty' }, 'No collections yet. Assemble one to share a set of assets as a single link.'),
    panelHost);
}

/** The editor for one collection, or a blank one when `existing` is null. */
function renderCollectionEditor(existing, known, nameOf, host, opener) {
  const err = errSpan();
  const creating = !existing;
  const idInput = el('input', { value: existing?.id ?? '', placeholder: 'launch-kit', ...(creating ? {} : { disabled: 'disabled' }) });
  const nameInput = el('input', { value: existing?.name ?? '', placeholder: 'Launch kit' });
  const descInput = el('input', { value: existing?.description ?? '', placeholder: 'What this set is for' });
  // An empty list is nobody, left when the last group was taken away. Saving
  // with the field empty keeps it so.
  const closed = Array.isArray(existing?.groups) && !existing.groups.length;
  const groupsInput = el('input', {
    value: !existing?.groups || existing.groups === '*' ? '' : existing.groups.join(', '),
    placeholder: closed ? 'no one (or: design, sales)' : 'everyone (or: design, sales)',
  });

  // Working model: the ordered member ids. Mutated in place by the row controls.
  const members = [...(existing?.members ?? [])];
  const membersHost = el('div', { class: 'stack' });
  const picker = el('select', { 'aria-label': 'Asset to add' },
    el('option', { value: '' }, 'Add an asset…'),
    ...known.map((a) => el('option', { value: a.id }, `${a.name} (${a.id})`)));

  const renderMembers = () => {
    membersHost.replaceChildren(
      ...members.map((id, i) => el('div', { class: 'formrow' },
        el('div', {},
          el('label', {}, `${i + 1}.`),
          el('div', {}, nameOf.get(id) ?? id, el('div', { class: 'muted mono' }, id))),
        el('div', {}, el('label', {}, ' '),
          el('div', { class: 'lc-actions' },
            el('button', { disabled: i === 0 ? 'disabled' : null, title: 'Move up',
              onclick: () => { members.splice(i - 1, 0, members.splice(i, 1)[0]); renderMembers(); } }, '↑'),
            el('button', { disabled: i === members.length - 1 ? 'disabled' : null, title: 'Move down',
              onclick: () => { members.splice(i + 1, 0, members.splice(i, 1)[0]); renderMembers(); } }, '↓'),
            el('button', { onclick: () => { members.splice(i, 1); renderMembers(); } }, 'Remove')))))
      ,
      ...(members.length ? [] : [el('p', { class: 'empty' }, 'No assets in this set yet.')]));
  };
  renderMembers();
  picker.onchange = () => {
    const id = picker.value;
    picker.value = '';
    if (!id || members.includes(id)) return; // a repeat keeps its first position
    members.push(id);
    renderMembers();
  };

  const linkHost = el('div', { class: 'stack' });
  const showLink = (link, sentence) => linkHost.replaceChildren(
    el('p', { class: 'sub', style: 'margin:0 0 6px' }, sentence(link)),
    el('div', { class: 'lc-actions' },
      el('span', { class: 'mono url-cell', title: link.url }, link.url),
      copyButton(() => link.url, 'Copy')));
  // Licences (plans/82 M4): a dry run first. With nothing held the link is
  // made at once; otherwise the held files are listed with their reasons and
  // the maker chooses to leave them out or to include them anyway, with a note.
  const mintLink = async (btn, kind, sentence) => {
    err.textContent = '';
    btn.disabled = true;
    const body = { kind, target: { collectionId: existing.id } };
    try {
      const dry = await api('/api/v1/links?dryRun=1', { method: 'POST', body });
      if (!dry.held) { showLink(await api('/api/v1/links', { method: 'POST', body }), sentence); btn.disabled = false; return; }
      const note = el('input', { maxlength: '500', placeholder: 'The sponsor asked for the full set', 'aria-label': 'Note' });
      const without = el('button', { onclick: async () => {
        try { showLink(await api('/api/v1/links', { method: 'POST', body }), sentence); } catch (e) { err.textContent = e.message; }
      } }, 'Make the link without them');
      const include = armConfirmButton({}, 'Include them anyway', 'Send the held files with this link?', async (disarm) => {
        try { showLink(await api('/api/v1/links', { method: 'POST', body: { ...body, includeHeld: true, ...(note.value.trim() ? { note: note.value.trim() } : {}) } }), sentence); }
        catch (e) { err.textContent = e.message; disarm(); }
      });
      const held = dry.files.filter((f) => f.travels === false);
      linkHost.replaceChildren(
        el('p', {}, `${dry.travel} of ${dry.files.length} files travel. ${held.length === 1 ? 'This one is' : `These ${held.length} are`} held back by the licence gate, when it is on:`),
        el('ul', {}, ...held.map((f) => el('li', {}, `${f.name}: ${f.licence || 'licence not recorded'}${f.conditions?.length ? ` (conditions recorded, not yet interpreted: ${f.conditions.join(', ')})` : ''}`))),
        el('p', { class: 'sub flush' }, 'Including them is your choice for this link only, remembered against each file as it is now. A file added to the collection later, or a new version, is not included. The ZIP\u2019s credits say the sender chose to carry them.'),
        field('Note (optional)', note),
        el('div', { class: 'lc-actions' }, without, include));
    } catch (e) { err.textContent = e.message; }
    btn.disabled = false;
  };
  const shareBtn = el('button', { onclick: () => mintLink(shareBtn, 'share', (link) => `Anyone with this link sees this collection until ${when(link.expiresAt)}.`) }, 'Create a share link');
  const zipBtn = el('button', { onclick: () => mintLink(zipBtn, 'download', (link) => `This link downloads the whole set as a zip, until ${when(link.expiresAt)}.`) }, 'Create a download-all link');

  const saveBtn = el('button', { class: 'primary', onclick: async () => {
    err.textContent = '';
    const id = (idInput.value || '').trim();
    if (!id) { err.textContent = 'Enter an id: lowercase letters, digits and dashes.'; return; }
    saveBtn.disabled = true;
    const groups = groupsInput.value.split(',').map((g) => g.trim()).filter(Boolean);
    try {
      await api(`/api/v1/catalog/collections/${encodeURIComponent(id)}`, { method: 'PUT', body: {
        name: nameInput.value.trim(),
        description: descInput.value.trim(),
        members,
        groups: groups.length ? groups : closed ? [] : '*',
      } });
      toast(creating ? `Created ${id}` : `Saved ${id}`);
      route();
    } catch (e) { err.textContent = e.message; saveBtn.disabled = false; }
  } }, creating ? 'Create collection' : 'Save collection');

  const deleteBtn = creating ? null : armConfirmButton({ class: 'danger' }, 'Delete', 'Really delete?', async (disarm) => {
    err.textContent = '';
    try {
      await api(`/api/v1/catalog/collections/${encodeURIComponent(existing.id)}`, { method: 'DELETE' });
      toast(`Deleted ${existing.id}`);
      route();
    } catch (e) { err.textContent = e.message; disarm(); }
  });

  const heading = el('h2', { class: 'flush', tabindex: '-1' }, creating ? 'New collection' : existing.name);
  requestAnimationFrame(() => heading.focus());
  return el('div', { class: 'card stack' },
    el('div', { class: 'list-bar' }, heading,
      el('button', { onclick: () => { host.replaceChildren(); opener?.focus?.(); } }, 'Close')),
    el('div', { class: 'formrow' }, field('Id', idInput), field('Name', nameInput)),
    el('div', { class: 'formrow' }, field('Description', descInput), field('Visible to (groups)', groupsInput)),
    closed ? el('p', { class: 'sub flush' }, 'No one sees this collection now. Name a group, or enter * for everyone.') : null,
    el('div', { class: 'stack' },
      el('h3', { class: 'detail-h' }, 'Assets, in the order they are shown'),
      el('p', { class: 'sub', style: 'margin:0 0 8px' },
        'You can only add assets you can see yourself. A collection link never reaches further than its curator could.'),
      el('p', {}, picker),
      membersHost),
    creating
      ? null
      : el('div', { class: 'stack' },
          el('h3', { class: 'detail-h' }, 'Share it'),
          el('div', { class: 'lc-actions' }, shareBtn, zipBtn),
          linkHost),
    el('p', {}, el('div', { class: 'lc-actions' }, saveBtn, deleteBtn)),
    err);
}

export async function viewCatalog(main) {
  const [index, lifecycle, queue] = await Promise.all([
    loadCatalogAssetIndex(),
    canAction('catalog.expire') ? api('/api/v1/catalog/lifecycle') : Promise.resolve({ rows: [] }),
    submissionQueue(),
  ]);
  const collections = await collectionsCard(index);
  const byId = new Map((index.assets ?? []).map((a) => [a.id, a]));
  const rowsById = new Map(lifecycle.rows.map((r) => [r.assetId, r]));
  const ids = new Set([...byId.keys(), ...rowsById.keys()]);
  const entries = [...ids].map((id) => {
    const asset = byId.get(id);
    const row = rowsById.get(id);
    return { id, type: asset?.type ?? '—', tags: asset?.tags ?? [], provider: asset?.provider ?? null, state: row?.state ?? 'live', validUntil: row?.validUntil ?? null, asset: asset ?? null };
  }).sort((a, b) => a.id.localeCompare(b.id));

  const detailHost = el('div', { class: 'stack' });
  const onInspect = (entry) => openCatalogInspect(entry, detailHost);

  const hdr = await activityHeader('Catalog changes per day.', [
    { key: 'a', label: 'Changes', match: ['catalog.'] },
  ]);
  // Submit (plans/31 section 3, plan 299): the console's own upload door to
  // the route the CLI and the app use. Opens in place above the tables.
  const submitHost = el('div', {});
  const submitAction = canAction('catalog.submit') ? el('button', { class: 'primary page-action', type: 'button', onclick: () => {
    const panel = createSubmitPanel({ el, field, toast, assets: index.assets ?? [], directPublish: canAction('catalog.submit.direct'), onClose: () => { submitHost.replaceChildren(); submitAction.focus(); }, onSubmitted: (r) => { invalidateCatalogAssetIndex(); if (r.state === 'submitted') setTimeout(route, 1500); } });
    submitHost.replaceChildren(panel.element);
    scrollIntoViewMotionSafe(submitHost);
    panel.focus();
  } }, navIcon('catalog'), 'Submit an asset') : null;
  // Hidden tags (plan 299): the census loads only when the card is opened.
  const tagsCard = canAction('policy.edit') ? (() => {
    const panel = createTagPanel('*', { el, field, api, toast });
    const card = el('details', { class: 'card tag-card' }, el('summary', {}, 'Tags'), panel.element);
    let loaded = false;
    card.addEventListener('toggle', () => { if (card.open && !loaded) { loaded = true; void panel.load(); } });
    return card;
  })() : null;
  main.append(
    el('div', { class: 'page-heading' },
      headingWithTip('h1', 'Assets', 'Shared assets, their expiry dates and availability.'),
      submitAction),
    ...(hdr ? [hdr] : []),
    submitHost,
    ...(queue ? [queue] : []),
    ...(tagsCard ? [tagsCard] : []),
    ...(collections ? [collections] : []),
    el('div', { class: 'card' },
      el('h2', {}, 'Served assets'),
      entries.length
        ? dataTable(
            [{ label: '', w: '48px', sort: false }, { label: 'Asset', w: '210px' }, 'Type', 'Tags', 'State', { label: 'Expires', sort: 'date' }, { label: 'Actions', sort: false }],
            entries,
            {
              renderRow: (e) => catalogRow(e, onInspect),
              sortValues: (e) => ['', `${e.asset?.name ?? ''} ${e.id}`.trim(), e.type, (e.tags ?? []).join(' '), e.state, e.validUntil ?? '', ''],
              csvValues: (e) => ['', e.id, e.type, (e.tags ?? []).join(', '), e.state, e.validUntil ? when(e.validUntil) : '—', ''],
              searchText: (e) => `${e.asset?.name ?? ''} ${e.id} ${e.type} ${(e.tags ?? []).join(' ')} ${e.provider ?? ''} ${e.state}`.toLowerCase(),
            })
        : el('p', { class: 'empty' }, 'No catalog assets found. Mount a brand pack to populate this table.')),
    detailHost,
  );
}
