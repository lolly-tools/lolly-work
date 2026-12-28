// SPDX-License-Identifier: MPL-2.0
/**
 * Focused review conversation module for Lolly Work approvals (Plan 88).
 *
 * Keeps the review conversation open across proof requests and revisions:
 * - Shows object name, requester, revision, destination, due time and visual proof
 * - Provides swipeable + accessible Previous / Current comparison with text change summary
 * - Separates Ask for preview, Request changes, Approve, and Reject and close
 * - Supports anchored feedback (object, page, time range) with general comment fallback
 * - Handles policy-only (non-visual) approvals without demanding an image
 * - Restores exact queue position on return
 */

export const QUEUE_POSITION_KEY = 'lw-approval-queue-pos:v1';

/** True when the server/session advertises open review conversation support. */
export function hasReviewConversationCapability(source) {
  if (!source || typeof source !== 'object') return false;
  if (source.reviewConversations) return true;
  if (source.capabilities?.reviewConversations) return true;
  return false;
}

/** Older-client guard: waiting_for_proof and changes_requested are never approvable. */
export function isItemApprovable(approval) {
  if (!approval || typeof approval !== 'object') return false;
  if (typeof approval.approvable === 'boolean') return approval.approvable;
  return approval.state === 'submitted' || approval.state === 'in_review';
}

export function isWaitingState(state) {
  return state === 'waiting_for_proof' || state === 'changes_requested';
}

export function isTerminalState(state) {
  return state === 'approved' || state === 'rejected' || state === 'withdrawn';
}

export function nextOwnerLabel(approval) {
  const owner = approval?.nextOwner;
  if (owner === 'requester') return 'Next: Requester';
  if (owner === 'approver') return 'Next: Reviewer';
  if (owner === 'none') return 'Closed';
  if (isTerminalState(approval?.state)) return 'Closed';
  if (isWaitingState(approval?.state)) return 'Next: Requester';
  return 'Next: Reviewer';
}

export function stateDisplay(state) {
  switch (state) {
    case 'approved': return { cls: 'live', label: 'Approved' };
    case 'rejected': return { cls: 'revoked', label: 'Rejected and closed' };
    case 'withdrawn': return { cls: '', label: 'Withdrawn' };
    case 'waiting_for_proof': return { cls: 'warn', label: 'Waiting for preview' };
    case 'changes_requested': return { cls: 'warn', label: 'Changes requested' };
    case 'submitted': return { cls: 'review', label: 'Submitted' };
    default: return { cls: 'review', label: 'In review' };
  }
}

export function formatTimeMs(ms) {
  const totalSec = Math.max(0, Math.floor(Number(ms || 0) / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${min}:${String(sec).padStart(2, '0')}`;
}

export function formatAnchorLabel(anchor) {
  if (!anchor || typeof anchor !== 'object' || anchor.kind === 'general') return 'General';
  if (anchor.kind === 'object') {
    return anchor.label ? `Object: ${anchor.label} (${anchor.objectId})` : `Object: ${anchor.objectId}`;
  }
  if (anchor.kind === 'page') {
    return anchor.label ? `Page ${anchor.page}: ${anchor.label}` : `Page ${anchor.page}`;
  }
  if (anchor.kind === 'time_range') {
    const span = `${formatTimeMs(anchor.startMs)}-${formatTimeMs(anchor.endMs)}`;
    return anchor.label ? `${span} (${anchor.label})` : span;
  }
  return 'General';
}

export function formatDueTime(iso) {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  try {
    return `Due ${date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}`;
  } catch {
    return `Due ${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
  }
}

function safeSessionStorage(win = typeof window !== 'undefined' ? window : null) {
  try {
    return win?.sessionStorage ?? null;
  } catch {
    return null;
  }
}

/** Save exact queue position (focused item, scroll offset, filter) for return navigation. */
export function saveQueuePosition(state, storage = safeSessionStorage()) {
  if (!storage || !state || typeof state !== 'object') return false;
  try {
    const payload = {
      focusId: typeof state.focusId === 'string' ? state.focusId : '',
      scrollY: Number.isFinite(Number(state.scrollY)) ? Math.max(0, Math.round(Number(state.scrollY))) : 0,
      filter: typeof state.filter === 'string' ? state.filter : 'all',
      returnHref: typeof state.returnHref === 'string' ? state.returnHref : '#/approvals',
      savedAt: Date.now(),
    };
    storage.setItem(QUEUE_POSITION_KEY, JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

/** Restore previously saved queue position, or null when absent/invalid. */
export function restoreQueuePosition(storage = safeSessionStorage()) {
  if (!storage) return null;
  try {
    const raw = storage.getItem(QUEUE_POSITION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      focusId: typeof parsed.focusId === 'string' ? parsed.focusId : '',
      scrollY: Number.isFinite(Number(parsed.scrollY)) ? Math.max(0, Number(parsed.scrollY)) : 0,
      filter: typeof parsed.filter === 'string' ? parsed.filter : 'all',
      returnHref: typeof parsed.returnHref === 'string' ? parsed.returnHref : '#/approvals',
      savedAt: Number(parsed.savedAt || 0),
    };
  } catch {
    return null;
  }
}

export function clearQueuePosition(storage = safeSessionStorage()) {
  try {
    storage?.removeItem(QUEUE_POSITION_KEY);
  } catch {
    // Ignore restricted storage environments.
  }
}

function makeEl(doc) {
  return function el(tag, attrs = {}, ...kids) {
    const node = doc.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') node.className = v;
      else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
      else if (k in node && (k === 'disabled' || k === 'checked' || k === 'hidden' || k === 'muted' || k === 'open' || k === 'value')) node[k] = v;
      else node.setAttribute(k, v === true ? '' : String(v));
    }
    for (const kid of kids.flat()) {
      if (kid === null || kid === undefined || kid === false) continue;
      node.append(kid.nodeType ? kid : doc.createTextNode(String(kid)));
    }
    return node;
  };
}

function defaultHexOf(buffer) {
  return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function makeIdempotencyKey(prefix) {
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

const APPROVAL_NOT_RECORDED_COPY = {
  'opted-out': 'The requester chose not to record this approval in the file.',
  'not-offered': 'This approval is not recorded in the file.',
  'instance-off': 'This instance does not record approvals in files.',
  'no-signing-identity': 'This server has no signing identity, so the approval is not in the file.',
  'engine-unsupported': 'This server cannot record approvals in files yet.',
  'too-large': 'This file is too large to update, so the approval is not in the file.',
  'no-route': 'This format cannot carry the record yet, so the approval is not in the file.',
  'no-credential': 'The reviewed file has no Content Credentials to update, so the approval is not in the file.',
};

function approvalRecordSummary(a, x) {
  const record = x.credentialRecord;
  if (record?.state === 'recorded') return 'The approval is recorded in this file\'s Content Credentials: the approval id, the date and the reviewed digest.';
  if (record) return `${APPROVAL_NOT_RECORDED_COPY[record.reason] ?? 'The approval could not be recorded in the file.'} The approved file is the file as reviewed.`;
  if (isTerminalState(a.state)) return null;
  if (x.recordInCredentials === true) return 'If approved, the file\'s Content Credentials record the approval id, the date and this digest. Nothing else changes.';
  if (x.recordInCredentials === false) return 'The requester chose not to record this approval in the file.';
  return null;
}

/** Resolve the expected SHA-256 for an artifact response: when approved, the
 *  server may return credential-enriched bytes whose digest is stated in
 *  `repr-digest`; before approval, only the frozen reviewed sha256 counts. */
function expectedDigestFromResponse(res, approval, fallbackSha, isCurrent = true) {
  if (isCurrent && approval.state === 'approved') {
    const stated = /^sha-256=:(.+):$/.exec(res.headers?.get?.('repr-digest') ?? '')?.[1];
    if (stated) {
      return [...atob(stated)].map((c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('');
    }
  }
  return fallbackSha;
}

function inferToolIdFromApproval(approval) {
  if (approval.exportReview?.toolId) return approval.exportReview.toolId;
  const ref = String(approval.subjectRef ?? '');
  const m = /^(?:tool:)?([a-z0-9][a-z0-9-]*)(?:\/|$)/.exec(ref);
  return m ? m[1] : 'design';
}

function inferFormatFromFile(file) {
  const name = String(file?.name || '').toLowerCase();
  const ext = /\.([a-z0-9]+)$/.exec(name)?.[1];
  if (ext) return ext === 'jpeg' ? 'jpg' : ext;
  const type = String(file?.type || '').toLowerCase();
  if (type === 'image/png') return 'png';
  if (type === 'image/jpeg') return 'jpg';
  if (type === 'image/svg+xml') return 'svg';
  if (type === 'image/webp') return 'webp';
  if (type === 'application/pdf') return 'pdf';
  if (type === 'video/mp4') return 'mp4';
  return 'png';
}

export const PROOF_PART_BYTES = 1024 * 1024;

/** Upload a selected preview file through the parts protocol and return the
 *  exportReview descriptor expected by POST /api/v1/approvals/:id/revise. */
export async function uploadApprovalProofFile(file, approval, { api, fetch: fetchFn = globalThis.fetch } = {}) {
  if (!file) throw new Error('Choose a preview file to attach.');
  if (!api) throw new Error('API client unavailable for file upload.');
  if (!globalThis.crypto?.subtle) throw new Error('This browser cannot compute the file SHA-256 digest.');
  const buf = new Uint8Array(await file.arrayBuffer());
  const checksum = defaultHexOf(await crypto.subtle.digest('SHA-256', buf));
  const parts = [];
  for (let at = 0; at < buf.byteLength; at += PROOF_PART_BYTES) {
    const chunk = buf.subarray(at, Math.min(buf.byteLength, at + PROOF_PART_BYTES));
    parts.push({ size: chunk.byteLength, checksum: defaultHexOf(await crypto.subtle.digest('SHA-256', chunk)) });
  }
  const init = await api('/api/v1/uploads', {
    method: 'POST',
    body: {
      scope: 'approval-artifact',
      name: file.name || 'preview.png',
      contentType: file.type || 'application/octet-stream',
      size: buf.byteLength,
      checksum,
      parts,
    },
  });
  const uploadId = init?.upload?.id;
  if (!uploadId) throw new Error('Upload could not be started.');
  for (let n = 0, at = 0; n < parts.length; n++) {
    const chunk = buf.subarray(at, at + parts[n].size);
    const put = await fetchFn(`/api/v1/uploads/${encodeURIComponent(uploadId)}/parts/${n}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/octet-stream' },
      body: chunk,
    });
    if (!put.ok) throw new Error('Uploading a file part failed.');
    at += parts[n].size;
  }
  await api(`/api/v1/uploads/${encodeURIComponent(uploadId)}/finalize`, { method: 'POST', body: {} });
  return {
    uploadId,
    checksum,
    toolId: inferToolIdFromApproval(approval),
    format: inferFormatFromFile(file),
    name: file.name || 'preview.png',
  };
}

function buildAnchorControls(el) {
  const kindSelect = el('select', { class: 'rv-anchor-kind', 'aria-label': 'Feedback location' },
    el('option', { value: 'general' }, 'General comment'),
    el('option', { value: 'object' }, 'Specific object'),
    el('option', { value: 'page' }, 'Page number'),
    el('option', { value: 'time_range' }, 'Time range (seconds)'),
  );
  const objectInput = el('input', { type: 'text', class: 'rv-anchor-field', placeholder: 'Object ID (e.g. headline-box)', 'aria-label': 'Object ID', hidden: true });
  const pageInput = el('input', { type: 'number', min: 1, max: 10000, class: 'rv-anchor-field', placeholder: 'Page #', 'aria-label': 'Page number', hidden: true });
  const startInput = el('input', { type: 'number', min: 0, step: 0.5, class: 'rv-anchor-field', placeholder: 'Start (sec)', 'aria-label': 'Start time in seconds', hidden: true });
  const endInput = el('input', { type: 'number', min: 0, step: 0.5, class: 'rv-anchor-field', placeholder: 'End (sec)', 'aria-label': 'End time in seconds', hidden: true });
  const labelInput = el('input', { type: 'text', class: 'rv-anchor-field', placeholder: 'Optional label', 'aria-label': 'Anchor label', hidden: true });

  const sync = () => {
    const k = kindSelect.value;
    objectInput.hidden = k !== 'object';
    pageInput.hidden = k !== 'page';
    startInput.hidden = k !== 'time_range';
    endInput.hidden = k !== 'time_range';
    labelInput.hidden = k === 'general';
  };
  kindSelect.addEventListener('change', sync);
  sync();

  const readAnchor = () => {
    const k = kindSelect.value;
    const label = labelInput.value.trim();
    if (k === 'object') {
      const objectId = objectInput.value.trim();
      if (!objectId) return { error: 'Enter an object ID or switch to General comment.' };
      return { anchor: { kind: 'object', objectId, ...(label ? { label } : {}) } };
    }
    if (k === 'page') {
      const page = Number(pageInput.value);
      if (!Number.isSafeInteger(page) || page < 1) return { error: 'Enter a valid page number (1 or higher).' };
      return { anchor: { kind: 'page', page, ...(label ? { label } : {}) } };
    }
    if (k === 'time_range') {
      const startSec = Number(startInput.value);
      const endSec = Number(endInput.value);
      if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || startSec < 0 || endSec < startSec) {
        return { error: 'Enter a valid start and end time in seconds.' };
      }
      return { anchor: { kind: 'time_range', startMs: Math.round(startSec * 1000), endMs: Math.round(endSec * 1000), ...(label ? { label } : {}) } };
    }
    return { anchor: { kind: 'general' } };
  };

  const reset = () => {
    kindSelect.value = 'general';
    objectInput.value = '';
    pageInput.value = '';
    startInput.value = '';
    endInput.value = '';
    labelInput.value = '';
    sync();
  };

  const element = el('div', { class: 'rv-anchor-row' }, kindSelect, objectInput, pageInput, startInput, endInput, labelInput);
  return { element, readAnchor, reset, kindSelect };
}

/**
 * Accessible Previous / Current version comparison with button controls,
 * keyboard arrow switching, phone touch swipe, and structured text change summary.
 */
export function renderVersionComparison(approval, deps = {}) {
  const doc = deps.document ?? document;
  const el = deps.el ?? makeEl(doc);
  const fetchFn = deps.fetch ?? globalThis.fetch;
  const urlCollector = deps.objectUrls ?? [];
  const revisions = Array.isArray(approval.revisions) ? approval.revisions : [];
  if (revisions.length < 2) return null;

  const currentSnap = revisions[revisions.length - 1];
  const prevSnap = revisions[revisions.length - 2];
  let active = 'current';
  let loadSeq = 0;
  const loadedBlobs = new Map();

  const statusLive = el('div', { class: 'rv-compare-notice', role: 'status', 'aria-live': 'polite' });
  const stage = el('div', { class: 'rv-compare-stage', tabindex: '0', 'aria-label': 'Version proof preview' });
  const actionsBar = el('div', { class: 'appr-file-actions' });

  const prevBtn = el('button', {
    type: 'button',
    class: 'btn btn-sm rv-compare-btn',
    'data-compare': 'previous',
    'aria-pressed': 'false',
    onclick: () => selectVersion('previous'),
  }, `Previous (Rev ${prevSnap.revision})`);

  const currBtn = el('button', {
    type: 'button',
    class: 'btn btn-sm rv-compare-btn is-active',
    'data-compare': 'current',
    'aria-pressed': 'true',
    onclick: () => selectVersion('current'),
  }, `Current (Rev ${currentSnap.revision})`);

  const renderStage = async (which) => {
    const seq = ++loadSeq;
    const snap = which === 'previous' ? prevSnap : currentSnap;
    const isCurrent = which === 'current';
    const x = isCurrent ? (approval.exportReview ?? snap.exportReview ?? null) : (snap.exportReview ?? null);
    statusLive.textContent = which === 'previous'
      ? `Viewing revision ${snap.revision} (earlier version). Approving applies only to revision ${currentSnap.revision} (current).`
      : `Viewing revision ${snap.revision} (current version).`;
    actionsBar.replaceChildren();

    if (!x) {
      stage.replaceChildren(
        el('div', { class: 'rv-compare-textproof' },
          el('p', { class: 'rv-compare-revtitle' }, `Revision ${snap.revision}: ${snap.title}`),
          el('p', { class: 'muted' }, snap.subjectRef ? `Reference: ${snap.subjectRef}` : 'No visual file attached to this revision.'),
          el('p', {}, snap.summary || 'No summary recorded.')),
      );
      return;
    }

    if (x.removedAt) {
      stage.replaceChildren(el('p', { class: 'muted' }, 'This revision file was removed. Its SHA-256 digest stays on record.'));
      return;
    }

    if (approval.mine && approval.state !== 'approved') {
      stage.replaceChildren(
        el('div', { class: 'rv-compare-textproof' },
          el('p', {}, `${x.format.toUpperCase()} · ${x.name}`),
          el('p', { class: 'mono muted' }, `SHA-256 ${x.sha256.slice(0, 12)}…${x.sha256.slice(-8)}`),
          el('p', { class: 'muted' }, 'Reviewers inspect this file directly. It is released to you once approved.')),
      );
      return;
    }

    const fetchUrl = isCurrent ? (approval.exportReview?.artifactUrl ?? x.artifactUrl) : x.artifactUrl;
    const cacheKey = `${snap.revision}:${x.sha256}:${approval.state}`;
    const cached = loadedBlobs.get(cacheKey);
    let blobUrl = cached?.url;
    let digestChecked = cached?.digestChecked ?? null;
    if (!blobUrl && fetchFn && fetchUrl) {
      stage.replaceChildren(el('p', { class: 'muted', role: 'status' }, `Loading revision ${snap.revision} proof…`));
      try {
        const res = await fetchFn(fetchUrl);
        if (seq !== loadSeq) return;
        if (!res.ok) {
          stage.replaceChildren(el('p', { class: 'muted', role: 'alert' }, res.status === 410 ? 'This revision proof has expired.' : 'Could not load revision proof.'));
          return;
        }
        const blob = await res.blob();
        if (seq !== loadSeq) return;
        if (globalThis.crypto?.subtle) {
          const expected = expectedDigestFromResponse(res, approval, x.sha256, isCurrent);
          const digest = defaultHexOf(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()));
          if (seq !== loadSeq) return;
          if (digest !== expected) {
            stage.replaceChildren(el('p', { class: 'muted', role: 'alert' }, 'Revision proof digest mismatch.'));
            return;
          }
          digestChecked = true;
        } else {
          digestChecked = false;
        }
        blobUrl = URL.createObjectURL(blob);
        urlCollector.push(blobUrl);
        loadedBlobs.set(cacheKey, { url: blobUrl, digestChecked });
        if (isCurrent && typeof deps.onCurrentToken === 'function') {
          const tok = res.headers?.get?.('x-lolly-review-token');
          if (tok) deps.onCurrentToken(tok);
        }
      } catch {
        if (seq !== loadSeq) return;
        stage.replaceChildren(el('p', { class: 'muted', role: 'alert' }, 'Could not reach the server to load this revision proof.'));
        return;
      }
    }
    if (seq !== loadSeq) return;

    const label = `${which === 'previous' ? 'Previous' : 'Current'} proof (revision ${snap.revision}) for ${approval.objectName || approval.title}`;
    if (blobUrl && x.preview === 'image') {
      stage.replaceChildren(el('img', { src: blobUrl, alt: label }));
    } else if (blobUrl && x.preview === 'video') {
      // Muted and paused by default (no autoplay motion).
      stage.replaceChildren(
        el('video', { src: blobUrl, controls: '', muted: true, preload: 'metadata', 'aria-label': label }),
        el('p', { class: 'muted rv-motion-note' }, 'Motion starts paused and muted. Use controls to inspect frames.'),
      );
    } else if (blobUrl && x.preview === 'audio') {
      stage.replaceChildren(el('audio', { src: blobUrl, controls: '', 'aria-label': label }));
    } else if (blobUrl && x.preview === 'pdf') {
      stage.replaceChildren(el('a', { href: blobUrl, target: '_blank', rel: 'noopener', class: 'btn btn-sm' }, `Open revision ${snap.revision} PDF`));
    } else {
      stage.replaceChildren(
        el('p', { class: 'mono muted' }, `${x.format.toUpperCase()} · SHA-256 ${x.sha256.slice(0, 12)}…${x.sha256.slice(-8)}`),
      );
    }
    if (blobUrl && isCurrent) {
      const recorded = x.credentialRecord?.state === 'recorded';
      actionsBar.replaceChildren(...[
        el('a', { href: blobUrl, download: x.name, class: approval.mine ? 'btn primary btn-sm' : 'btn btn-sm' }, approval.state === 'approved' ? 'Download approved file' : 'Download'),
        recorded ? el('a', { href: `${fetchUrl}?file=reviewed`, download: x.name, class: 'btn btn-sm' }, 'Download reviewed file') : null,
        el('span', { class: 'muted' }, digestChecked === true ? 'Digest checked.' : 'Digest check unavailable in this browser.'),
      ].filter(Boolean));
    }
  };

  const selectVersion = (which) => {
    active = which;
    const isPrev = which === 'previous';
    prevBtn.setAttribute('aria-pressed', isPrev ? 'true' : 'false');
    currBtn.setAttribute('aria-pressed', isPrev ? 'false' : 'true');
    prevBtn.classList.toggle('is-active', isPrev);
    currBtn.classList.toggle('is-active', !isPrev);
    void renderStage(which);
  };

  // Phone touch swipe support alongside accessible Previous / Current buttons.
  let touchStartX = null;
  stage.addEventListener('touchstart', (ev) => {
    touchStartX = ev.changedTouches?.[0]?.clientX ?? null;
  }, { passive: true });
  stage.addEventListener('touchend', (ev) => {
    if (touchStartX === null) return;
    const endX = ev.changedTouches?.[0]?.clientX;
    if (typeof endX !== 'number') return;
    const delta = endX - touchStartX;
    touchStartX = null;
    if (delta >= 40 && active !== 'previous') selectVersion('previous');
    else if (delta <= -40 && active !== 'current') selectVersion('current');
  }, { passive: true });

  stage.addEventListener('keydown', (ev) => {
    if (ev.key === 'ArrowLeft') { ev.preventDefault(); selectVersion('previous'); }
    else if (ev.key === 'ArrowRight') { ev.preventDefault(); selectVersion('current'); }
  });

  // Accessible text change summary + reassessment notice.
  const diffItems = (currentSnap.changes || []).map((c) => {
    const label = c.label || c.field;
    const text = c.before != null && c.after != null
      ? `${label}: "${c.before}" -> "${c.after}"`
      : c.after != null
        ? `${label}: added "${c.after}"`
        : c.before != null
          ? `${label}: removed "${c.before}"`
          : `${label}: updated`;
    return el('li', {}, text);
  });

  const changeSummary = el('section', { class: 'rv-diff-summary', 'aria-label': 'Change summary' },
    el('h3', { class: 'rv-section-title' }, `What changed in revision ${currentSnap.revision}`),
    el('p', {}, currentSnap.summary || 'Submitted a revised version.'),
    diffItems.length ? el('ul', { class: 'rv-diff-list' }, ...diffItems) : null,
    currentSnap.reassessment
      ? el('p', { class: 'rv-reassessment-note' }, currentSnap.reassessment.reason)
      : null,
  );

  const bar = el('div', { class: 'rv-compare-bar', role: 'group', 'aria-label': 'Compare versions' }, prevBtn, currBtn);
  const wrap = el('div', { class: 'rv-compare' }, bar, statusLive, stage, actionsBar, changeSummary);
  void renderStage('current');
  return { element: wrap, selectVersion, getActive: () => active };
}

/**
 * Render the unified conversation timeline (actions + anchored comments),
 * preserving earlier decisions (marking superseded approvals clearly).
 */
export function renderConversationTimeline(approval, deps = {}) {
  const doc = deps.document ?? document;
  const el = deps.el ?? makeEl(doc);
  const relTime = deps.relTime ?? ((iso) => iso || '');

  const items = [];
  for (const act of approval.actions || []) {
    const verb = act.action === 'approve' ? 'Approved'
      : act.action === 'reject' ? 'Rejected and closed'
      : act.action === 'request_proof' ? 'Asked for preview'
      : act.action === 'request_changes' ? 'Requested changes'
      : act.action === 'revise' ? `Submitted revision ${act.subjectRevision ?? ''}`.trim()
      : act.action === 'withdraw' ? 'Withdrew request'
      : act.action;
    items.push({
      at: act.at || '',
      kind: act.action,
      actor: act.actorName ?? act.actor,
      verb,
      body: act.comment || '',
      anchor: act.anchor,
      rev: act.subjectRevision,
      superseded: Boolean(act.superseded),
    });
  }
  for (const c of approval.comments || []) {
    items.push({
      at: c.at || '',
      kind: 'comment',
      actor: c.actorName ?? c.actor,
      verb: 'Commented',
      body: c.body,
      anchor: c.anchor,
      rev: c.subjectRevision,
      superseded: false,
    });
  }
  items.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));

  if (!items.length) return null;

  return el('section', { class: 'rv-thread', 'aria-label': 'Review conversation history' },
    el('h3', { class: 'rv-section-title' }, 'Conversation history'),
    el('ol', { class: 'rv-thread-list' },
      ...items.map((item) => el('li', { class: `rv-thread-item rv-kind-${item.kind}${item.superseded ? ' is-superseded' : ''}` },
        el('div', { class: 'rv-thread-head' },
          el('strong', {}, item.verb),
          ' by ',
          item.actor,
          item.rev ? el('span', { class: 'rv-rev-pill' }, `Rev ${item.rev}`) : null,
          item.superseded ? el('span', { class: 'rv-superseded-pill' }, 'Earlier revision - reassessed') : null,
          item.anchor && item.anchor.kind !== 'general'
            ? el('span', { class: 'rv-anchor-chip' }, formatAnchorLabel(item.anchor))
            : null,
          item.at ? el('span', { class: 'muted' }, ' · ', relTime(item.at)) : null),
        item.body ? el('p', { class: 'rv-thread-body' }, item.body) : null,
      )),
    ),
  );
}

const DELIVERY_IMAGE_BYTES = 16 * 1024 * 1024;

/** What a delivery waiting for approval would send: the picture, the words posted
 *  with the file, where it goes and the exact file to open. */
export function deliveryReviewSection(el, approval, { fmtBytes = (n) => `${n} B`, when = (iso) => iso } = {}) {
  const d = approval.deliveryReview;
  const post = d.post ?? {};
  const line = (label, text) => (text ? el('p', {}, `${label}: ${text}`) : null);
  const stage = /^image\//.test(d.contentType) && d.size <= DELIVERY_IMAGE_BYTES ? el('div', { class: 'appr-file-stage' }) : null;
  stage?.append(el('img', {
    src: d.fileUrl, alt: post.altText || d.name, loading: 'lazy',
    onerror: () => stage.replaceChildren(el('p', { class: 'muted' }, 'The picture could not be shown. Download the file to check it.')),
  }));
  return el('div', { class: 'appr-file' },
    stage,
    post.title ? el('p', { class: 'appr-file-covers' }, post.title) : null,
    post.postCopy ? el('p', { class: 'cal-copy-preview' }, post.postCopy) : null,
    post.hashtags?.length ? el('p', { class: 'muted cal-hashtags' }, post.hashtags.join(' ')) : null,
    el('div', { class: 'appr-file-facts' },
      d.postUnreadable ? el('p', { role: 'alert' }, 'The text of this post could not be read, so you cannot approve this request yet.') : null,
      line('Content warning', post.contentWarning),
      line('Alt text', post.altText),
      line('First comment', post.firstComment),
      line(post.ctaLabel ? `Link (${post.ctaLabel})` : 'Link', post.utmUrl) ?? line('Button label', post.ctaLabel),
      post.aiGenerated ? el('p', {}, 'The post is labelled as made with AI.') : null,
      el('p', {}, `Goes to ${d.destinationLabel}${d.deliverNotBefore ? `, not before ${when(d.deliverNotBefore)}` : ''}`),
      el('p', {}, `${d.format.toUpperCase()} · ${d.name} · ${fmtBytes(d.size)}`),
      el('p', { class: 'mono', title: d.sha256 }, `SHA-256 ${d.sha256.slice(0, 12)}…${d.sha256.slice(-8)}`)),
    el('div', { class: 'appr-file-actions' },
      el('a', { class: 'btn btn-sm', href: d.fileUrl, download: '' }, 'Download the file')));
}

/**
 * Render one Plan 88 review conversation card.
 */
export function renderReviewConversationCard(approval, opts = {}) {
  const doc = opts.document ?? document;
  const el = opts.el ?? makeEl(doc);
  const api = opts.api;
  const toast = opts.toast ?? (() => {});
  const onChanged = opts.onChanged ?? (() => {});
  const relTime = opts.relTime ?? ((iso) => iso || '');
  const fetchFn = opts.fetch ?? globalThis.fetch;
  const objectUrls = opts.objectUrls ?? [];
  const actionable = Boolean(opts.actionable) && isItemApprovable(approval);
  const focused = Boolean(opts.focused);
  const isPolicyOnly = approval.approvalMode === 'policy-only';
  const subjectRev = approval.subjectRevision ?? 1;
  const st = stateDisplay(approval.state);

  const errEl = el('p', { class: 'form-err rv-err', role: 'alert' });
  let reviewToken = opts.initialReviewToken ?? null;
  let brandPageOpened = !approval.brandPage;
  let approveBtn = null;
  const syncApproveDisabled = () => {
    if (!approveBtn) return;
    if (!isItemApprovable(approval)) {
      approveBtn.disabled = true;
      return;
    }
    if (approval.exportReview && !isPolicyOnly) {
      approveBtn.disabled = !reviewToken;
    } else if (approval.brandPage) {
      approveBtn.disabled = !brandPageOpened;
    } else if (approval.deliveryReview?.postUnreadable) {
      approveBtn.disabled = true;
    } else {
      approveBtn.disabled = false;
    }
  };

  // Header metadata: object name, requester, revision, destination, due time, next owner.
  const dueText = formatDueTime(approval.dueAt);
  const metaParts = [
    approval.chainName || approval.chainId,
    approval.mine ? 'Requested by you' : `Requested by ${approval.createdByName ?? approval.createdBy}`,
    `Rev ${subjectRev}`,
    approval.destination ? `Destination: ${approval.destination}` : null,
    dueText,
    approval.createdAt ? relTime(approval.createdAt) : null,
  ].filter(Boolean);

  const header = el('div', { class: 'appr-head rv-head' },
    el('div', { class: 'appr-headmain' },
      el('div', { class: 'appr-title rv-object-name' }, approval.objectName || approval.title),
      el('div', { class: 'appr-meta' }, metaParts.join(' · '))),
    el('div', { class: 'rv-head-badges' },
      el('span', { class: `status ${st.cls}`.trim() }, st.label),
      el('span', { class: `rv-owner-badge rv-owner-${approval.nextOwner || (isWaitingState(approval.state) ? 'requester' : isTerminalState(approval.state) ? 'none' : 'approver')}` }, nextOwnerLabel(approval)),
    ),
  );

  // Proof / specialized evidence / policy stage
  let missingProof = false;
  const proofSections = [];
  const hasMultiRev = Array.isArray(approval.revisions) && approval.revisions.length >= 2;
  // A delivery sends the file and text it was made with, so nothing here replaces them.
  const isDelivery = approval.subjectType === 'delivery';
  const isCatalogSub = !approval.exportReview && approval.subjectType === 'asset' && /^inst\//.test(approval.subjectRef ?? '');
  const fmtBytes = opts.fmtBytes ?? ((n) => `${n} B`);
  let openActionMode = null;

  const buildExportReviewSection = () => {
    const x = approval.exportReview;
    const recorded = x.credentialRecord?.state === 'recorded';
    const recordLine = approvalRecordSummary(approval, x);
    const variantLine = x.covers === 'template-variants' && x.templateRef
      ? el('p', { class: 'appr-file-covers' }, `Approves ${x.templateRef.name || x.templateRef.id} v${x.templateRef.version} as ${x.format.toUpperCase()} for every price, logo and contact. This file is one example.`)
      : null;
    const stage = el('div', { class: 'appr-file-stage' });
    const actionsBar = el('div', { class: 'appr-file-actions' });
    const facts = el('div', { class: 'appr-file-facts' },
      el('p', {}, `${x.format.toUpperCase()} · ${x.name}`),
      el('p', { class: 'mono', title: x.sha256 }, `${recorded ? 'Reviewed SHA-256' : 'SHA-256'} ${x.sha256.slice(0, 12)}…${x.sha256.slice(-8)}`),
      recorded ? el('p', { class: 'mono', title: x.credentialRecord.sha256 }, `Approved file SHA-256 ${x.credentialRecord.sha256.slice(0, 12)}…${x.credentialRecord.sha256.slice(-8)}`) : null,
      recordLine ? el('p', {}, recordLine) : null,
    );
    const loadSingle = async () => {
      if (x.removedAt) {
        stage.replaceChildren(
          el('p', { class: 'muted' }, 'This preview file is no longer available.'),
          actionable ? el('button', { type: 'button', class: 'primary btn-sm', onclick: () => openActionMode?.('request_proof', 'The attached preview expired. Please upload a fresh preview on this thread.') }, 'Ask for preview') : null,
        );
        return;
      }
      if (approval.mine && approval.state !== 'approved') {
        stage.replaceChildren(el('p', { class: 'muted' }, 'Reviewers inspect this file directly. It is released to you once approved.'));
        return;
      }
      if (!fetchFn || !x.artifactUrl) return;
      stage.replaceChildren(el('p', { class: 'muted', role: 'status' }, 'Loading visual proof…'));
      try {
        const res = await fetchFn(x.artifactUrl);
        if (!res.ok) {
          stage.replaceChildren(
            el('p', { class: 'muted', role: 'alert' }, res.status === 410 ? 'This preview file is unavailable.' : 'Could not load the preview.'),
            actionable ? el('button', { type: 'button', class: 'primary btn-sm', onclick: () => openActionMode?.('request_proof', 'The attached preview is unavailable. Please send a fresh preview on this thread.') }, 'Ask for preview') : null,
          );
          return;
        }
        const blob = await res.blob();
        let checked = null;
        if (globalThis.crypto?.subtle) {
          const expected = expectedDigestFromResponse(res, approval, x.sha256, true);
          const digest = defaultHexOf(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()));
          checked = digest === expected;
          if (!checked) {
            stage.replaceChildren(el('p', { class: 'muted', role: 'alert' }, 'This file does not match its recorded SHA-256 digest.'));
            return;
          }
        }
        const url = URL.createObjectURL(blob);
        objectUrls.push(url);
        const alt = `Visual proof for ${approval.objectName || approval.title}`;
        if (x.preview === 'image') stage.replaceChildren(el('img', { src: url, alt }));
        else if (x.preview === 'video') {
          stage.replaceChildren(
            el('video', { src: url, controls: '', muted: true, preload: 'metadata', 'aria-label': alt }),
            el('p', { class: 'muted rv-motion-note' }, 'Motion starts paused and muted.'),
          );
        } else if (x.preview === 'audio') stage.replaceChildren(el('audio', { src: url, controls: '', 'aria-label': alt }));
        else if (x.preview === 'pdf') stage.replaceChildren(el('a', { href: url, target: '_blank', rel: 'noopener', class: 'btn btn-sm' }, 'Open PDF proof'));
        else stage.replaceChildren(el('p', { class: 'muted' }, 'Download the file to inspect it.'));
        actionsBar.replaceChildren(...[
          el('a', { href: url, download: x.name, class: approval.mine ? 'btn primary btn-sm' : 'btn btn-sm' }, approval.state === 'approved' ? 'Download approved file' : 'Download'),
          recorded ? el('a', { href: `${x.artifactUrl}?file=reviewed`, download: x.name, class: 'btn btn-sm' }, 'Download reviewed file') : null,
          el('span', { class: 'muted' }, checked === true ? 'Digest checked.' : 'Digest check unavailable in this browser.'),
        ].filter(Boolean));
        const tok = res.headers?.get?.('x-lolly-review-token');
        if (tok) {
          reviewToken = tok;
          syncApproveDisabled();
        }
      } catch {
        stage.replaceChildren(el('p', { class: 'muted', role: 'alert' }, 'Could not reach the server to load the preview.'));
      }
    };
    void loadSingle();
    return el('div', { class: 'appr-file' }, variantLine, stage, facts, actionsBar);
  };

  if (isPolicyOnly) {
    proofSections.push(el('div', { class: 'rv-policy-box' },
      el('strong', {}, 'Policy decision (no visual proof required)'),
      el('p', { class: 'muted flush' }, approval.policyDecision || `Approving confirms this ${approval.subjectType} policy decision without requiring an image.`),
    ));
  } else {
    if (approval.brandPage) {
      const page = approval.brandPage;
      proofSections.push(el('div', { class: 'appr-brand-page' },
        el('p', {}, `${page.name}, revision ${page.revision}: ${page.files} files, ${fmtBytes(page.size)}${page.held ? `, ${page.held} held back` : ''}.`),
        el('p', { class: 'mono bp-digest' }, `SHA-256 ${page.digest}`),
        el('p', {}, el('a', {
          href: page.preview,
          target: '_blank',
          rel: 'noopener',
          class: 'link-btn',
          onclick: () => { brandPageOpened = true; syncApproveDisabled(); },
        }, actionable ? 'Open the page to review it' : 'Open the page')),
        actionable ? el('p', { class: 'muted' }, 'Approving makes this page public, even when this instance needs a sign-in.') : null,
      ));
    }
    if (approval.brandEdit) {
      const edit = approval.brandEdit;
      const lines = el('div', { class: 'bedit-lines' }, el('p', { class: 'muted' }, 'Loading what changed…'));
      if (api && edit.detail) {
        void api(edit.detail).then((detail) => {
          const rendered = (detail?.lines || []).map((line) => (typeof opts.brandEditLine === 'function' ? opts.brandEditLine(el, line) : el('p', { class: 'mono' }, String(line?.path || line))));
          lines.replaceChildren(...rendered);
        }).catch((error) => lines.replaceChildren(el('p', { class: 'form-err', role: 'status' }, error?.message || 'Could not load brand edit diff.')));
      }
      proofSections.push(el('div', { class: 'appr-brand-page' },
        el('p', {}, `Revision ${edit.revision}: ${edit.changes} ${edit.changes === 1 ? 'change' : 'changes'}.`),
        lines,
        el('p', { class: 'mono bp-digest' }, `SHA-256 ${edit.digest}`),
        actionable ? el('p', { class: 'muted' }, 'Approving changes the colours everyone on this instance draws with, with no redeploy.') : null,
      ));
    }
    if (approval.deliveryReview) proofSections.push(deliveryReviewSection(el, approval, { fmtBytes, when: opts.when }));
    if (approval.sourceReview) {
      proofSections.push(el('div', { class: 'appr-meta rv-source-evidence' },
        el('p', {}, `${approval.sourceReview.purpose} · ${approval.sourceReview.target}`),
        ...(approval.sourceReview.files || []).map((file) => el('p', { class: 'mono' },
          `${file.assetId} · version ${file.version} · ${file.format} · SHA-256 ${file.sha256} `,
          el('a', { href: `/catalog/${file.assetId}/${encodeURIComponent(file.format)}?v=${file.version}`, download: `review-v${file.version}.${file.format}` }, 'Download reviewed original'))),
        el('p', { class: 'muted' }, 'Review covers this frozen source set. Source access, historical attributes and final delivery approval remain separate.'),
      ));
    }
    if (isCatalogSub) {
      const shortId = String(approval.subjectRef ?? '').replace(/^inst\//, '');
      const bytesUrl = `/api/v1/catalog/submissions/${encodeURIComponent(shortId)}/bytes`;
      const subStage = el('div', { class: 'appr-file-stage' });
      const img = el('img', {
        src: bytesUrl,
        alt: `Submitted file for ${approval.objectName || approval.title}`,
        loading: 'lazy',
        onerror: () => { subStage.replaceChildren(el('p', { class: 'muted' }, 'Open this submission in Assets to inspect its file and metadata.')); },
      });
      subStage.append(img);
      proofSections.push(el('div', { class: 'appr-file' },
        subStage,
        el('div', { class: 'appr-file-actions' },
          el('span', { class: 'mono muted' }, approval.subjectRef),
          el('a', { class: 'btn btn-sm', href: '#/catalog' }, 'Inspect submitted file in Assets')),
      ));
    }
    // Always mount exportReview proof loader (even alongside specialized panels) so
    // the server-required x-lolly-review-token is fetched and Approve works.
    if (hasMultiRev) {
      const cmp = renderVersionComparison(approval, {
        document: doc,
        el,
        fetch: fetchFn,
        objectUrls,
        onCurrentToken: (tok) => { reviewToken = tok; syncApproveDisabled(); },
      });
      if (cmp?.element) proofSections.push(cmp.element);
    } else if (approval.exportReview) {
      proofSections.push(buildExportReviewSection());
    } else if (!proofSections.length) {
      // Visual approval with missing proof: offer Ask for preview (keeps conversation OPEN!).
      proofSections.push(el('div', { class: 'appr-nofile-box rv-missing-proof' },
        el('p', { class: 'appr-nofile' }, 'No preview is attached yet.')));
      missingProof = true;
    }
  }

  // Timeline (preserved comments + earlier decisions)
  const timeline = renderConversationTimeline(approval, { document: doc, el, relTime });

  // Action footer
  const footer = el('div', { class: 'appr-foot rv-foot' });
  const actionRow = el('div', { class: 'appr-act rv-actions' });
  let pendingKey = null;
  let pendingMode = null;

  const submitAct = async (action, comment, anchor) => {
    errEl.textContent = '';
    if (!api) return false;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      errEl.textContent = 'You are offline. Your note is kept here; retry once reconnected.';
      return false;
    }
    const key = pendingKey && pendingMode === action ? pendingKey : makeIdempotencyKey(action);
    pendingKey = key;
    pendingMode = action;
    try {
      const payload = {
        action,
        comment: comment || undefined,
        ...(anchor ? { anchor } : {}),
        subjectRevision: subjectRev,
        approvalRevision: approval.approvalRevision,
        idempotencyKey: key,
        ...(approval.sourceReview ? { sourceFingerprint: approval.sourceReview.fingerprint } : {}),
        ...(approval.brandPage ? { brandPageDigest: approval.brandPage.digest } : {}),
        ...(approval.brandEdit ? { brandEditDigest: approval.brandEdit.digest } : {}),
        ...(approval.deliveryReview ? { deliveryDigest: approval.deliveryReview.digest } : {}),
        ...(approval.exportReview
          ? {
              artifactFingerprint: approval.exportReview.fingerprint,
              ...(action === 'approve' && reviewToken ? { reviewToken } : {}),
            }
          : {}),
      };
      const result = await api(`/api/v1/approvals/${encodeURIComponent(approval.id)}/act`, { method: 'POST', body: payload });
      pendingKey = null;
      pendingMode = null;
      const msg = action === 'approve' ? `Approved "${approval.objectName || approval.title}"`
        : action === 'request_proof' ? (result?.deduplicated ? 'Preview request already open on this thread.' : 'Asked for preview. Conversation remains open.')
        : action === 'request_changes' ? (result?.deduplicated ? 'Change request already recorded.' : 'Requested changes. Conversation remains open.')
        : `Rejected and closed "${approval.objectName || approval.title}"`;
      toast(msg);
      onChanged(result);
      return true;
    } catch (e) {
      errEl.textContent = e?.message || 'Action failed. Reopen or try again.';
      return false;
    }
  };

  if (actionable) {
    approveBtn = el('button', {
      type: 'button',
      class: approval.exportReview || approval.deliveryReview || isPolicyOnly ? 'primary' : null,
      'data-review-action': 'approve',
      onclick: () => void submitAct('approve'),
    }, 'Approve');
    syncApproveDisabled();

    const askProofBtn = !isPolicyOnly && !isCatalogSub && !isDelivery
      ? el('button', {
          type: 'button',
          class: missingProof ? 'primary' : null,
          'data-review-action': 'request_proof',
          onclick: () => openActionMode('request_proof', 'Please attach a visual preview for review.'),
        }, 'Ask for preview')
      : null;

    const reqChangesBtn = el('button', {
      type: 'button',
      'data-review-action': 'request_changes',
      onclick: () => openActionMode('request_changes', ''),
    }, 'Request changes');

    const rejectCloseBtn = el('button', {
      type: 'button',
      class: 'danger-outline',
      'data-review-action': 'reject',
      onclick: () => openActionMode('reject', ''),
    }, 'Reject and close');

    const noteInput = el('input', {
      type: 'text',
      class: 'cmt',
      placeholder: 'Add details for the requester',
      'aria-label': 'Review note',
    });
    const anchorControls = buildAnchorControls(el);
    let currentFormMode = null;

    const showRest = () => {
      currentFormMode = null;
      errEl.textContent = '';
      noteInput.value = '';
      anchorControls.reset();
      actionRow.replaceChildren(...[approveBtn, askProofBtn, reqChangesBtn, rejectCloseBtn].filter(Boolean));
    };

    const confirmBtn = el('button', {
      type: 'button',
      onclick: async () => {
        const text = noteInput.value.trim();
        if ((currentFormMode === 'reject' || currentFormMode === 'request_changes') && !text) {
          errEl.textContent = currentFormMode === 'reject'
            ? 'Add a reason before rejecting and closing.'
            : 'Describe the requested changes so the requester knows what to update.';
          noteInput.focus();
          return;
        }
        const parsedAnchor = anchorControls.readAnchor();
        if (parsedAnchor.error) {
          errEl.textContent = parsedAnchor.error;
          return;
        }
        await submitAct(currentFormMode, text, parsedAnchor.anchor);
      },
    }, 'Send');

    const cancelBtn = el('button', { type: 'button', onclick: showRest }, 'Cancel');

    openActionMode = (mode, prefill = '') => {
      currentFormMode = mode;
      errEl.textContent = '';
      noteInput.value = prefill;
      const hint = mode === 'request_proof'
        ? 'Keeps this conversation open and assigns the next step to the requester.'
        : mode === 'request_changes'
          ? 'Keeps this conversation open and preserves comments until a revised version arrives.'
          : 'Rejecting permanently closes this request. Use Request changes or Ask for preview to keep the thread open.';
      confirmBtn.className = mode === 'reject' ? 'danger' : 'primary';
      confirmBtn.textContent = mode === 'request_proof'
        ? 'Send preview request'
        : mode === 'request_changes'
          ? 'Send change request'
          : 'Reject and close';
      noteInput.placeholder = mode === 'reject' ? 'Reason for rejecting and closing' : 'What should the requester update?';
      actionRow.replaceChildren(
        el('div', { class: 'rv-action-form' },
          el('p', { class: 'muted flush' }, hint),
          noteInput,
          mode !== 'reject' ? anchorControls.element : null,
          el('div', { class: 'rv-action-form-btns' }, confirmBtn, cancelBtn),
        ),
      );
      noteInput.focus();
    };

    showRest();
    footer.append(actionRow, errEl);
  } else if (isWaitingState(approval.state) && !approval.mine && opts.canRemind !== false) {
    // Reviewer view while waiting on requester: clearly NOT approvable.
    const remindBtn = el('button', {
      type: 'button',
      class: 'btn btn-sm',
      'data-review-action': 'remind',
      onclick: async () => {
        if (!api) return;
        errEl.textContent = '';
        try {
          const r = await api(`/api/v1/approvals/${encodeURIComponent(approval.id)}/remind`, { method: 'POST', body: {} });
          toast(r?.deduplicated ? 'Reminder already sent recently.' : 'Reminder sent to the requester.');
        } catch (e) {
          errEl.textContent = e?.message || 'Could not send reminder.';
        }
      },
    }, 'Send reminder');
    footer.append(
      el('div', { class: 'rv-waiting-bar' },
        el('span', { class: 'muted' }, 'Waiting on requester. This item cannot be approved until a revised submission arrives.'),
        remindBtn,
      ),
      errEl,
    );
  } else if (isWaitingState(approval.state) && approval.mine) {
    // Requester response panel on the same open thread.
    const needsProofUpload = approval.state === 'waiting_for_proof' && !isDelivery;
    const showFilePicker = !isDelivery && (needsProofUpload || !isPolicyOnly);
    const summaryInput = el('input', { type: 'text', class: 'cmt', placeholder: isDelivery ? 'Reply to the reviewer' : 'What changed in this revision?', 'aria-label': isDelivery ? 'Reply to the reviewer' : 'Change summary' });
    const fileInput = showFilePicker
      ? el('input', {
          type: 'file',
          class: 'rv-proof-file',
          accept: 'image/*,video/*,audio/*,application/pdf',
          'aria-label': needsProofUpload ? 'Preview file (required)' : 'Updated preview file (optional)',
        })
      : null;
    const refInput = isDelivery ? null : el('input', { type: 'text', class: 'cmt', placeholder: 'Updated reference (optional)', 'aria-label': 'Updated reference' });
    let reviseKey = null;
    const uploadFn = opts.uploadProofFile ?? ((f) => uploadApprovalProofFile(f, approval, { api, fetch: fetchFn }));
    const submitReviseBtn = el('button', {
      type: 'button',
      class: 'primary btn-sm',
      'data-review-action': 'revise',
      onclick: async () => {
        if (!api) return;
        errEl.textContent = '';
        const summary = summaryInput.value.trim();
        if (!summary) { errEl.textContent = isDelivery ? 'Write a reply first.' : 'Add a short summary of what changed.'; summaryInput.focus(); return; }
        const chosenFile = fileInput?.files?.[0] ?? null;
        if (needsProofUpload && !chosenFile) {
          errEl.textContent = 'Choose a preview file to attach before submitting.';
          fileInput?.focus();
          return;
        }
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          errEl.textContent = 'You are offline. Your summary is kept here; retry once reconnected.';
          return;
        }
        reviseKey = reviseKey || makeIdempotencyKey('revise');
        try {
          const uploadedExportReview = chosenFile ? await uploadFn(chosenFile) : undefined;
          const updated = await api(`/api/v1/approvals/${encodeURIComponent(approval.id)}/revise`, {
            method: 'POST',
            body: {
              summary,
              ...(uploadedExportReview ? { exportReview: uploadedExportReview } : {}),
              ...(refInput?.value.trim() ? { subjectRef: refInput.value.trim() } : {}),
              idempotencyKey: reviseKey,
            },
          });
          reviseKey = null;
          toast(`Submitted revision ${updated?.subjectRevision ?? subjectRev + 1} on this thread.`);
          onChanged(updated);
        } catch (e) {
          errEl.textContent = e?.message || 'Could not submit revision.';
        }
      },
    }, isDelivery ? 'Send reply' : needsProofUpload ? 'Submit preview revision' : 'Submit revised piece');

    footer.append(
      el('div', { class: 'rv-requester-reply' },
        el('p', { class: 'rv-turn-callout' }, isDelivery
          ? 'Your turn: a reviewer asked for changes. This request always sends the file and text it was made with. Send a new one if they need to change, or reply here.'
          : needsProofUpload
          ? 'Your turn: a reviewer asked for a preview. Attach the preview file and submit your revision on this same thread.'
          : 'Your turn: changes were requested. Submit your updated piece on this same thread.'),
        summaryInput,
        fileInput,
        refInput,
        submitReviseBtn,
      ),
      errEl,
    );
  }

  // Open-thread anchored comment composer (both requester and reviewer can post feedback).
  if (!isTerminalState(approval.state) && opts.allowComments !== false && api) {
    const cmtInput = el('input', { type: 'text', class: 'cmt', placeholder: 'Add an anchored or general comment…', 'aria-label': 'Add comment' });
    const cmtAnchor = buildAnchorControls(el);
    let cmtKey = null;
    const postBtn = el('button', {
      type: 'button',
      class: 'btn btn-sm',
      'data-review-action': 'comment',
      onclick: async () => {
        errEl.textContent = '';
        const text = cmtInput.value.trim();
        if (!text) { errEl.textContent = 'Enter a comment first.'; cmtInput.focus(); return; }
        const parsed = cmtAnchor.readAnchor();
        if (parsed.error) { errEl.textContent = parsed.error; return; }
        cmtKey = cmtKey || makeIdempotencyKey('cmt');
        try {
          const res = await api(`/api/v1/approvals/${encodeURIComponent(approval.id)}/comments`, {
            method: 'POST',
            body: { body: text, anchor: parsed.anchor, idempotencyKey: cmtKey },
          });
          cmtKey = null;
          cmtInput.value = '';
          cmtAnchor.reset();
          toast('Comment added.');
          onChanged(res?.approval ?? res);
        } catch (e) {
          errEl.textContent = e?.message || 'Could not post comment.';
        }
      },
    }, 'Post comment');
    footer.append(
      el('details', { class: 'rv-comment-composer' },
        el('summary', {}, 'Add anchored feedback or comment'),
        el('div', { class: 'rv-action-form' }, cmtInput, cmtAnchor.element, postBtn),
      ),
    );
  }

  return el('article', {
    class: focused ? 'appr-card rv-conv is-focused-item' : 'appr-card rv-conv',
    'data-approval-id': approval.id,
    'data-subject-revision': String(subjectRev),
    'data-approval-state': approval.state,
    ...(focused ? { 'data-doc-anchor': 'true' } : {}),
  },
    header,
    ...proofSections,
    timeline,
    footer.childNodes.length ? footer : null,
  );
}
