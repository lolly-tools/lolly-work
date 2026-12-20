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
  const loadedBlobs = new Map();

  const statusLive = el('div', { class: 'rv-compare-notice', role: 'status', 'aria-live': 'polite' });
  const stage = el('div', { class: 'rv-compare-stage', tabindex: '0', 'aria-label': 'Version proof preview' });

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
    const snap = which === 'previous' ? prevSnap : currentSnap;
    const x = snap.exportReview ?? (which === 'current' ? approval.exportReview : null);
    statusLive.textContent = which === 'previous'
      ? `Viewing revision ${snap.revision} (earlier version). Approving applies only to revision ${currentSnap.revision} (current).`
      : `Viewing revision ${snap.revision} (current version).`;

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

    const cacheKey = `${snap.revision}:${x.sha256}`;
    let blobUrl = loadedBlobs.get(cacheKey);
    if (!blobUrl && fetchFn && x.artifactUrl) {
      stage.replaceChildren(el('p', { class: 'muted', role: 'status' }, `Loading revision ${snap.revision} proof…`));
      try {
        const res = await fetchFn(x.artifactUrl);
        if (!res.ok) {
          stage.replaceChildren(el('p', { class: 'muted', role: 'alert' }, res.status === 410 ? 'This revision proof has expired.' : 'Could not load revision proof.'));
          return;
        }
        const blob = await res.blob();
        if (globalThis.crypto?.subtle) {
          const digest = defaultHexOf(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()));
          if (digest !== x.sha256) {
            stage.replaceChildren(el('p', { class: 'muted', role: 'alert' }, 'Revision proof digest mismatch.'));
            return;
          }
        }
        blobUrl = URL.createObjectURL(blob);
        urlCollector.push(blobUrl);
        loadedBlobs.set(cacheKey, blobUrl);
        if (which === 'current' && typeof deps.onCurrentToken === 'function') {
          const tok = res.headers?.get?.('x-lolly-review-token');
          if (tok) deps.onCurrentToken(tok);
        }
      } catch {
        stage.replaceChildren(el('p', { class: 'muted', role: 'alert' }, 'Could not reach the server to load this revision proof.'));
        return;
      }
    }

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
  const wrap = el('div', { class: 'rv-compare' }, bar, statusLive, stage, changeSummary);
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
  let approveBtn = null;
  const syncApproveDisabled = () => {
    if (!approveBtn) return;
    if (!isItemApprovable(approval)) {
      approveBtn.disabled = true;
      return;
    }
    if (approval.exportReview && !isPolicyOnly) {
      approveBtn.disabled = !reviewToken;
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

  // Proof / policy stage
  let proofSection = null;
  const hasMultiRev = Array.isArray(approval.revisions) && approval.revisions.length >= 2;
  let openActionMode = null;

  if (isPolicyOnly) {
    proofSection = el('div', { class: 'rv-policy-box' },
      el('strong', {}, 'Policy decision (no visual proof required)'),
      el('p', { class: 'muted flush' }, approval.policyDecision || `Approving confirms this ${approval.subjectType} policy decision without requiring an image.`),
    );
  } else if (hasMultiRev) {
    const cmp = renderVersionComparison(approval, {
      document: doc,
      el,
      fetch: fetchFn,
      objectUrls,
      onCurrentToken: (tok) => { reviewToken = tok; syncApproveDisabled(); },
    });
    proofSection = cmp?.element ?? null;
  } else if (approval.exportReview) {
    const x = approval.exportReview;
    const stage = el('div', { class: 'appr-file-stage' });
    const facts = el('div', { class: 'appr-file-facts' },
      el('p', {}, `${x.format.toUpperCase()} · ${x.name}`),
      el('p', { class: 'mono', title: x.sha256 }, `SHA-256 ${x.sha256.slice(0, 12)}…${x.sha256.slice(-8)}`),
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
        if (globalThis.crypto?.subtle) {
          const digest = defaultHexOf(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()));
          if (digest !== x.sha256) {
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
        const tok = res.headers?.get?.('x-lolly-review-token');
        if (tok) {
          reviewToken = tok;
          syncApproveDisabled();
        }
      } catch {
        stage.replaceChildren(el('p', { class: 'muted', role: 'alert' }, 'Could not reach the server to load the preview.'));
      }
    };
    proofSection = el('div', { class: 'appr-file' }, stage, facts);
    void loadSingle();
  } else {
    // Visual approval with missing proof: offer Ask for preview (keeps conversation OPEN!).
    proofSection = el('div', { class: 'appr-nofile-box rv-missing-proof' },
      el('p', { class: 'appr-nofile' }, 'No visual preview is attached yet.'),
      el('p', { class: 'muted flush' }, 'Ask for a preview to keep this conversation open and assign the next step to the requester.'),
      actionable
        ? el('div', { class: 'appr-file-actions' },
            el('button', {
              type: 'button',
              class: 'primary btn-sm',
              onclick: () => openActionMode?.('request_proof', 'Please attach a visual preview for this piece so we can review it.'),
            }, 'Ask for preview'))
        : null,
    );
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
      class: approval.exportReview || isPolicyOnly ? 'primary' : null,
      'data-review-action': 'approve',
      onclick: () => void submitAct('approve'),
    }, 'Approve');
    syncApproveDisabled();

    const askProofBtn = !isPolicyOnly
      ? el('button', {
          type: 'button',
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
    const summaryInput = el('input', { type: 'text', class: 'cmt', placeholder: 'What changed in this revision?', 'aria-label': 'Change summary' });
    const refInput = el('input', { type: 'text', class: 'cmt', placeholder: 'Updated reference (optional)', 'aria-label': 'Updated reference' });
    let reviseKey = null;
    const submitReviseBtn = el('button', {
      type: 'button',
      class: 'primary btn-sm',
      'data-review-action': 'revise',
      onclick: async () => {
        if (!api) return;
        errEl.textContent = '';
        const summary = summaryInput.value.trim();
        if (!summary) { errEl.textContent = 'Add a short summary of what changed.'; summaryInput.focus(); return; }
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          errEl.textContent = 'You are offline. Your summary is kept here; retry once reconnected.';
          return;
        }
        reviseKey = reviseKey || makeIdempotencyKey('revise');
        try {
          const updated = await api(`/api/v1/approvals/${encodeURIComponent(approval.id)}/revise`, {
            method: 'POST',
            body: {
              summary,
              ...(refInput.value.trim() ? { subjectRef: refInput.value.trim() } : {}),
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
    }, approval.state === 'waiting_for_proof' ? 'Submit preview revision' : 'Submit revised piece');

    footer.append(
      el('div', { class: 'rv-requester-reply' },
        el('p', { class: 'rv-turn-callout' }, approval.state === 'waiting_for_proof'
          ? 'Your turn: a reviewer asked for a preview. Submit your revision on this same thread.'
          : 'Your turn: changes were requested. Submit your updated piece on this same thread.'),
        summaryInput,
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
    proofSection,
    timeline,
    footer.childNodes.length ? footer : null,
  );
}
