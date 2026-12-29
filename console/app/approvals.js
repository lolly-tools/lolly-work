/** Approvals, messages and the audit log. */
import { brandEditLine } from '../brand-edits.js';
import { clearQueuePosition, deliveryReviewSection, hasReviewConversationCapability, isItemApprovable, renderReviewConversationCard, restoreQueuePosition, saveQueuePosition } from '../review-conversation.js';
import { renderTeamAudit } from '../team-audit.js';
import { api, el, fmt, fmtBytes, groupLabel, keyWords, scrollIntoViewMotionSafe, toast, when } from './page.js';
import { dataTable, errSpan, field, headingWithTip, helpTip, hideTip, numCell, showTip, whenCell } from './table.js';
import { canAction, lollyHref, lollySessionHref, noteWaitingCount, route, session } from '../app.js';
import { newTabLink } from './brand-pages.js';
import { activityHeader } from './charts.js';

// ── approvals ─────────────────────────────────────────────────────────────
/** State token: one visual language for the whole column — every state is a
 *  status-dot + label, never colour alone. approved=good, rejected=critical,
 *  in-progress=accent, withdrawn=muted. */
function stateChip(state) {
  const [cls, label] = state === 'approved' ? ['live', 'approved']
    : state === 'rejected' ? ['revoked', 'rejected']
    : state === 'withdrawn' ? ['', 'withdrawn']
    : state === 'waiting_for_proof' ? ['warn', 'waiting for preview']
    : state === 'changes_requested' ? ['warn', 'changes requested']
    : state === 'submitted' ? ['review', 'submitted']
    : ['review', 'in review'];
  return el('span', { class: `status ${cls}`.trim() }, label);
}

// Compact relative time ("3h ago"), falling back to an absolute stamp past a
// month so old approvals still read exactly.
export function relTime(iso) {
  if (!iso) return '';
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 45) return 'just now';
  const m = s / 60; if (m < 60) return `${Math.round(m)}m ago`;
  const h = m / 60; if (h < 24) return `${Math.round(h)}h ago`;
  const d = h / 24; if (d < 30) return `${Math.round(d)}d ago`;
  return when(iso);
}

// A step's clearance rule as a legible badge: any → 'Any one approves',
// {quorum:n} → 'Any n approve', all → 'All approve'.
function ruleLabel(rule) {
  if (rule === 'all') return 'All approve';
  if (rule && typeof rule === 'object' && rule.quorum) return `Any ${rule.quorum} approve`;
  return 'Any one approves';
}

// The full ordered step list, tolerating an older payload that only carried the
// current step (so the console never crashes mid-deploy).
function stepsOf(a) {
  if (Array.isArray(a.steps) && a.steps.length) return a.steps;
  const n = Math.max(1, a.stepCount || 1);
  return Array.from({ length: n }, (_, i) => ({
    name: i === a.stepIndex ? (a.stepName || `Step ${i + 1}`) : `Step ${i + 1}`,
    rule: i === a.stepIndex ? (a.stepRule ?? 'any') : 'any',
    groups: [],
  }));
}

// Per-node state derived from the approval's position + terminal state. Status
// colours (done/rejected) express STATE, never brand; the current-node ring is
// the only accent (wayfinding chrome).
function nodeState(a, i) {
  if (a.state === 'rejected') {
    const rej = [...a.actions].reverse().find((x) => x.action === 'reject');
    const at = rej ? rej.step : a.stepIndex;
    return i === at ? 'rejected' : i < at ? 'done' : 'unreached';
  }
  if (a.state === 'approved') return 'done';
  if (a.state === 'withdrawn') return i < a.stepIndex ? 'done' : i === a.stepIndex ? 'frozen' : 'unreached';
  // in-progress (submitted / in_review)
  return i < a.stepIndex ? 'done' : i === a.stepIndex ? 'current' : 'pending';
}

// A ~26px circular marker: ✓ for done, × for rejected, the ordinal otherwise.
function stepMarker(state, ordinal) {
  const svg = el('svg:svg', { class: `smark smark-${state}`, viewBox: '0 0 26 26', width: 26, height: 26, 'aria-hidden': 'true' });
  svg.append(el('circle:svg', { class: 'smark-ring', cx: 13, cy: 13, r: 11 }));
  if (state === 'done') svg.append(el('path:svg', { class: 'smark-glyph', d: 'M7.5 13.5l3.4 3.4L18.5 9.3', fill: 'none' }));
  else if (state === 'rejected') svg.append(el('path:svg', { class: 'smark-glyph', d: 'M9 9l8 8M17 9l-8 8', fill: 'none' }));
  else svg.append(el('text:svg', { class: 'smark-num', x: 13, y: 17, 'text-anchor': 'middle' }, String(ordinal)));
  return svg;
}

// One quote block per act on a node — rejection reasons are prominent (they
// drive the redo); approve notes are muted.
function actQuote(x) {
  return el('div', { class: `step-act${x.action === 'reject' ? ' reject' : ''}` },
    el('div', { class: 'step-act-who' },
      el('strong', {}, x.action === 'reject' ? 'Rejected' : 'Approved'),
      ' by ', x.actorName ?? x.actor,
      x.at ? el('span', { class: 'muted' }, ' · ', relTime(x.at)) : null),
    x.comment ? el('blockquote', { class: 'step-quote' }, x.comment) : null);
}

// A single stepper node.
function renderStep(a, i, { actionable }) {
  const step = stepsOf(a)[i];
  const st = nodeState(a, i);
  // A withdrawal is shown on the terminal cap, not on the step it froze.
  const acts = (a.actions || []).filter((x) => x.step === i && x.action !== 'withdraw');
  const approvedCount = new Set(acts.filter((x) => x.action === 'approve').map((x) => x.actor)).size;
  const quorum = step.rule && typeof step.rule === 'object' ? step.rule.quorum : null;
  // People read group names; the raw ids stay in the title attribute.
  const groupIds = (step.groups || []).join(', ');
  const groups = (step.groups || []).map(groupLabel).join(', ');
  const aria = `Step ${i + 1} of ${stepsOf(a).length}, ${step.name}, ${st}` + (groups ? `, ${groups}` : '');

  const body = el('div', { class: 'step-body' },
    el('div', { class: 'step-name' }, step.name,
      st === 'current' && actionable ? el('span', { class: 'turn-badge' }, 'Your turn') : null),
    el('div', { class: 'step-sub' },
      groups ? el('span', { class: 'muted', title: groupIds }, groups) : null,
      el('span', { class: 'rule-badge' }, ruleLabel(step.rule)),
      quorum ? el('span', { class: 'muted' }, `${approvedCount} of ${quorum} approved`) : null),
    // Who acted, with comments, on this node.
    ...acts.map(actQuote),
    // Current, in-progress node on a request card: who we're waiting on.
    st === 'current' && !actionable && groups ? el('div', { class: 'step-wait muted', title: groupIds }, `Waiting on ${groups}`) : null,
    // Routing targets pinged for the current step (nomination = routing, not exclusivity).
    st === 'current' && a.nomineeNames?.length ? el('div', { class: 'step-routed muted' }, `routed to: ${a.nomineeNames.join(', ')}`) : null,
  );

  return el('li', { class: `step ${st}`, 'aria-label': aria, ...(st === 'current' ? { 'aria-current': 'step' } : {}) },
    el('div', { class: 'step-rail' }, stepMarker(st, i + 1)),
    body);
}

// Shared horizontal stepper used identically in both sections. Approved and
// withdrawn append a terminal cap; a rejected node is itself the terminus.
function renderStepper(a, opts) {
  const steps = stepsOf(a);
  const nodes = steps.map((_, i) => renderStep(a, i, opts));
  if (a.state === 'approved') {
    const final = [...(a.actions || [])].reverse().find((x) => x.action === 'approve');
    nodes.push(el('li', { class: 'step cap-done', 'aria-label': 'Approved' },
      el('div', { class: 'step-rail' }, stepMarker('done', '✓')),
      el('div', { class: 'step-body' },
        el('div', { class: 'step-name' }, 'Approved'),
        final ? el('div', { class: 'step-sub' }, el('span', { class: 'muted' }, `by ${final.actorName ?? final.actor}`)) : null)));
  } else if (a.state === 'withdrawn') {
    const by = [...(a.actions || [])].reverse().find((x) => x.action === 'withdraw');
    nodes.push(el('li', { class: 'step cap-withdrawn', 'aria-label': 'Withdrawn' },
      el('div', { class: 'step-rail' }, stepMarker('frozen', '–')),
      el('div', { class: 'step-body' }, el('div', { class: 'step-name muted' }, 'Withdrawn'),
        by ? el('div', { class: 'step-sub' }, el('span', { class: 'muted' }, `by ${by.actorName ?? by.actor}`)) : null)));
  }
  return el('ol', { class: 'stepper' }, ...nodes);
}

// Inbox footer. At rest the row is Approve then Reject (plus Request preview when
// no file is attached). Reject swaps the row for a reason field, Reject request
// and Cancel, because a rejection needs a reason. `review` is the export review's
// panel state: approving a file needs that panel to have loaded the file, because
// the token that proves it comes with the bytes.
function approvalFooter(a, review) {
  const err = errSpan();
  const fileless = namesToolOnly(a);
  const reason = el('input', {
    class: 'cmt', placeholder: 'Reason for rejecting', 'aria-label': 'Reason for rejecting',
    oninput: () => clearNeed(),
    onkeydown: (event) => {
      if (event.key === 'Enter') { event.preventDefault(); void reject(); }
      else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); showRest(true); }
    },
  });
  const clearNeed = () => { reason.classList.remove('need'); reason.removeAttribute('aria-invalid'); };
  // A success calls route(), which rebuilds this view and refreshes the rail count.
  const act = async (action, comment) => {
    if (busy) return;
    const button = action === 'approve' ? approve : confirm;
    const label = button.textContent;
    setBusy(true);
    button.textContent = action === 'approve' ? 'Approving…' : 'Rejecting…';
    button.setAttribute('aria-busy', 'true');
    err.textContent = '';
    try {
      await api(`/api/v1/approvals/${a.id}/act`, { method: 'POST', body: { action, comment: comment || undefined, ...(a.sourceReview ? { sourceFingerprint: a.sourceReview.fingerprint } : {}), ...(a.brandPage ? { brandPageDigest: a.brandPage.digest } : {}), ...(a.brandEdit ? { brandEditDigest: a.brandEdit.digest } : {}), ...(a.deliveryReview ? { deliveryDigest: a.deliveryReview.digest } : {}), ...(a.exportReview ? { artifactFingerprint: a.exportReview.fingerprint, ...(review?.token ? { reviewToken: review.token } : {}) } : {}) } });
      toast(action === 'approve' ? `Approved “${a.title}”` : `Rejected “${a.title}”`);
      route();
    } catch (e) {
      button.textContent = label;
      button.removeAttribute('aria-busy');
      setBusy(false);
      err.textContent = e.message;
      if (row.isConnected && (!document.activeElement || document.activeElement === document.body || row.contains(document.activeElement))) {
        (action === 'approve' ? approve : reason).focus();
      }
    }
  };
  const approve = el('button', { type: 'button', class: fileless ? null : 'primary', onclick: () => act('approve') }, 'Approve');
  const blocked = () => Boolean(a.deliveryReview?.postUnreadable || (review && !review.token));
  approve.disabled = blocked();
  if (review) {
    review.onReady = () => { approve.disabled = busy || blocked(); };
    review.onRequestPreview = (prefill) => requestReason(prefill);
  }
  const rejectBtn = el('button', { type: 'button', onclick: () => showReason() }, 'Reject');
  const confirm = el('button', { type: 'button', class: 'danger', onclick: () => reject() }, 'Reject request');
  const cancel = el('button', { type: 'button', onclick: () => showRest(true) }, 'Cancel');
  const row = el('div', { class: 'appr-act' });
  let busy = false;
  const setBusy = (on) => {
    busy = on;
    confirm.disabled = on; cancel.disabled = on;
    approve.disabled = on || blocked();
    rejectBtn.disabled = on;
    reason.readOnly = on;
  };
  const showRest = (focus) => {
    if (busy) return;
    reason.value = ''; clearNeed(); err.textContent = '';
    row.replaceChildren(approve, rejectBtn);
    if (focus) rejectBtn.focus();
  };
  const showReason = () => {
    err.textContent = '';
    row.replaceChildren(reason, confirm, cancel);
    reason.focus();
  };
  const requestReason = (prefill = '') => {
    if (busy) return;
    err.textContent = '';
    clearNeed();
    reason.value = prefill;
    const consequence = el('p', { class: 'muted flush' }, 'Rejecting closes this request. Ask the requester to submit a new review with the preview attached.');
    row.replaceChildren(consequence, reason, confirm, cancel);
    reason.focus();
  };
  const reject = async () => {
    if (busy) return;
    const text = reason.value.trim();
    if (!text) { reason.classList.add('need'); reason.setAttribute('aria-invalid', 'true'); err.textContent = 'Add a reason before rejecting.'; reason.focus(); return; }
    clearNeed();
    await act('reject', text);
  };
  showRest(false);
  return { element: el('div', { class: 'appr-foot' }, row, err), requestReason };
}

// Object URLs for the files on screen, released when the view is built again.
let approvalFileUrls = [];
export const ARTWORK_AUTOLOAD_BYTES = 16 * 1024 * 1024;

const hexOf = (buffer) => [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, '0')).join('');

// Why an approved file holds no approval record, in plain words. Each ends with the
// same fact: the approved file is the file as reviewed.
const APPROVAL_NOT_RECORDED = {
  'opted-out': 'The requester chose not to record this approval in the file.',
  'not-offered': 'This approval is not recorded in the file.',
  'instance-off': 'This instance does not record approvals in files.',
  'no-signing-identity': 'This server has no signing identity, so the approval is not in the file.',
  'engine-unsupported': 'This server cannot record approvals in files yet.',
  'too-large': 'This file is too large to update, so the approval is not in the file.',
  'no-route': 'This format cannot carry the record yet, so the approval is not in the file.',
  'no-credential': 'The reviewed file has no Content Credentials to update, so the approval is not in the file.',
};

// One line on what this approval does to the file. "Recorded" appears only once the
// server has read the write back; before a decision it says what will be attempted.
function approvalRecordLine(a, x) {
  const record = x.credentialRecord;
  if (record?.state === 'recorded') return 'The approval is recorded in this file\'s Content Credentials: the approval id, the date and the reviewed digest.';
  if (record) return `${APPROVAL_NOT_RECORDED[record.reason] ?? 'The approval could not be recorded in the file.'} The approved file is the file as reviewed.`;
  if (a.state === 'approved' || a.state === 'rejected' || a.state === 'withdrawn') return null;
  if (x.recordInCredentials === true) return 'If approved, the file\'s Content Credentials record the approval id, the date and this digest. Nothing else changes.';
  if (x.recordInCredentials === false) return 'The requester chose not to record this approval in the file.';
  return null;
}

// The file an export review is about, or the plain facts when this person cannot
// have it yet. The artwork on screen is drawn from the bytes the digest was checked
// against, so what a reviewer sees is what the record names.
// A request that covers a template's variants (plans/82 M7) says so before the
// file: the reviewer sees one file and decides for every file from that version.
function variantCoverLine(x) {
  if (x.covers !== 'template-variants' || !x.templateRef) return null;
  const name = x.templateRef.name || x.templateRef.id;
  return el('p', { class: 'appr-file-covers' }, `Approves ${name} v${x.templateRef.version} as ${x.format.toUpperCase()} for every price, logo and contact. This file is one example.`);
}

function exportReviewPanel(a, { actionable }) {
  const x = a.exportReview;
  const state = { token: null, onReady: null, onRequestPreview: null };
  const recorded = x.credentialRecord?.state === 'recorded';
  const recordLine = approvalRecordLine(a, x);
  const figures = [x.format.toUpperCase(), x.widthPx && x.heightPx ? `${x.widthPx} × ${x.heightPx}` : null, fmtBytes(x.size), x.toolVersion ? `${x.toolId} ${x.toolVersion}` : x.toolId].filter(Boolean).join(' · ');
  const facts = el('div', { class: 'appr-file-facts' },
    el('p', {}, figures),
    el('p', { class: 'mono', title: x.sha256 }, `${recorded ? 'Reviewed SHA-256' : 'SHA-256'} ${x.sha256.slice(0, 12)}…${x.sha256.slice(-8)}`),
    recorded ? el('p', { class: 'mono', title: x.credentialRecord.sha256 }, `Approved file SHA-256 ${x.credentialRecord.sha256.slice(0, 12)}…${x.credentialRecord.sha256.slice(-8)}`) : null,
    recordLine ? el('p', {}, recordLine) : null,
    // A token's request (plans/82 M7): the file is the agent's own render, frozen as Work made it.
    x.origin === 'service-token' ? el('p', { class: 'appr-file-agent' }, 'An agent asked. This file is its own render, kept exactly as Lolly Work made it.') : null);
  const stage = el('div', { class: 'appr-file-stage' });
  const actions = el('div', { class: 'appr-file-actions' });
  const panel = el('div', { class: 'appr-file' }, variantCoverLine(x), stage, facts, actions);
  const say = (text, role) => { stage.replaceChildren(el('p', { class: 'muted', ...(role ? { role } : {}) }, text)); };
  const mine = a.relation === 'mine';
  const showExpiredRecovery = () => {
    const items = [
      actionable && a.state !== 'approved' && a.state !== 'rejected' && a.state !== 'withdrawn'
        ? el('button', {
            type: 'button',
            class: 'primary btn-sm',
            onclick: () => state.onRequestPreview?.('The attached preview file has expired; please send a fresh export for review.'),
          }, 'Return for a new preview')
        : null,
      x.sessionId ? el('a', { class: 'btn btn-sm', href: lollySessionHref(x.sessionId) }, 'Open session in Lolly') : null,
    ].filter(Boolean);
    actions.replaceChildren(...items);
  };
  if (x.removedAt) {
    say(x.removedBecause === 'withdrawn' ? 'This request was withdrawn, so its file was removed.' : 'This file was removed under the retention policy. Its digest stays on the record.');
    if (x.removedBecause !== 'withdrawn') showExpiredRecovery();
    return { element: panel, state };
  }
  if (mine && a.state !== 'approved') {
    say(a.state === 'rejected' ? 'This request was rejected, so the file is not released.' : 'Reviewers see this file. It is released to you once approved.');
    return { element: panel, state };
  }
  const load = async () => {
    say('Loading the file…', 'status');
    actions.replaceChildren();
    let res;
    try { res = await fetch(x.artifactUrl); } catch { say('The file could not be loaded. Reload to try again.', 'alert'); return; }
    if (!res.ok) {
      say(res.status === 410 ? 'This request no longer holds its file.' : 'The file could not be loaded. Reload to try again.', 'alert');
      if (res.status === 410) showExpiredRecovery();
      return;
    }
    const blob = await res.blob();
    let checked = null;
    // An approved file may be the signed update. The route states its digest, and it
    // is checked here the same way. Before a decision only the reviewed digest counts.
    const stated = /^sha-256=:(.+):$/.exec(res.headers.get('repr-digest') ?? '')?.[1];
    const expected = a.state === 'approved' && stated ? [...atob(stated)].map((c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('') : x.sha256;
    if (globalThis.crypto?.subtle) checked = hexOf(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())) === expected;
    if (checked === false) { say('This file does not match its recorded digest. Reject it, or ask for it to be sent again.', 'alert'); return; }
    const url = URL.createObjectURL(blob);
    approvalFileUrls.push(url);
    const label = `File for ${a.title}`;
    if (x.preview === 'image') stage.replaceChildren(el('img', { src: url, alt: label }));
    else if (x.preview === 'video') stage.replaceChildren(el('video', { src: url, controls: '', 'aria-label': label }));
    else if (x.preview === 'audio') stage.replaceChildren(el('audio', { src: url, controls: '', 'aria-label': label }));
    else if (x.preview === 'pdf') stage.replaceChildren(el('a', { href: url, target: '_blank', rel: 'noopener', class: 'btn' }, 'Open the PDF in a new tab'));
    else stage.replaceChildren(el('p', { class: 'muted' }, 'This format has no preview here. Download the file to check it.'));
    // replaceChildren writes a null out as the text "null", so the absent link is left out.
    actions.replaceChildren(...[
      el('a', { href: url, download: x.name, class: mine ? 'btn primary' : 'btn' }, a.state === 'approved' ? 'Download approved file' : 'Download'),
      recorded ? el('a', { href: `${x.artifactUrl}?file=reviewed`, download: x.name, class: 'btn' }, 'Download reviewed file') : null,
      checked === null ? el('span', { class: 'muted' }, 'This browser could not check the digest.') : el('span', { class: 'muted' }, 'Digest checked.')].filter(Boolean));
    if (actionable) {
      state.token = res.headers.get('x-lolly-review-token');
      if (state.token) state.onReady?.();
    }
  };
  if (x.size <= ARTWORK_AUTOLOAD_BYTES) void load();
  else stage.replaceChildren(el('button', { class: 'btn', onclick: load }, `Load the file (${fmtBytes(x.size)})`));
  return { element: panel, state };
}

// An older request names a tool or a session, not a file. Say so where a file would
// be. A catalog submission's subject is the asset itself, which has its own review.
const namesToolOnly = (a) => !a.exportReview && a.subjectType === 'asset' && !/^inst\//.test(a.subjectRef ?? '');
const isCatalogSubmissionSubject = (a) => !a.exportReview && a.subjectType === 'asset' && /^inst\//.test(a.subjectRef ?? '');

function approvalSubjectLollyHref(subjectRef) {
  const ref = String(subjectRef ?? '').trim();
  if (!ref || /^inst\//.test(ref)) return null;
  const directSes = /^(?:session:)?(ses_[A-Za-z0-9_-]+)$/.exec(ref);
  if (directSes) return lollySessionHref(directSes[1]);
  const toolSes = /^([a-z0-9][a-z0-9-]*)\/(ses_[A-Za-z0-9_-]+)$/.exec(ref);
  if (toolSes) return lollySessionHref(toolSes[2]);
  const toolMatch = /^(?:tool:)?([a-z0-9][a-z0-9-]*)(?:\/|$)/.exec(ref);
  if (toolMatch) return lollyHref(`/#/tool/${encodeURIComponent(toolMatch[1])}`);
  return null;
}

function noFileApprovalCallout(a, { actionable, onRequestPreview } = {}) {
  const openHref = approvalSubjectLollyHref(a.subjectRef);
  const actions = [
    actionable && onRequestPreview
      ? el('button', { type: 'button', class: 'primary btn-sm', onclick: () => onRequestPreview('Please attach a rendered preview file for visual sign-off.') }, 'Return for a preview')
      : null,
    openHref ? el('a', { class: 'btn btn-sm', href: openHref }, 'Open in Lolly') : null,
  ].filter(Boolean);
  return el('div', { class: 'appr-nofile-box' },
    el('p', { class: 'appr-nofile' }, 'No file is attached to this request.'),
    el('p', { class: 'muted flush' }, 'Approving signs off the request metadata without viewing a rendered file.'),
    actions.length ? el('div', { class: 'appr-file-actions' }, ...actions) : null);
}

function catalogSubmissionPreviewPanel(a) {
  const shortId = String(a.subjectRef ?? '').replace(/^inst\//, '');
  const bytesUrl = `/api/v1/catalog/submissions/${encodeURIComponent(shortId)}/bytes`;
  const stage = el('div', { class: 'appr-file-stage' });
  const img = el('img', {
    src: bytesUrl,
    alt: `Submitted file for ${a.title}`,
    loading: 'lazy',
    onerror: () => {
      stage.replaceChildren(el('p', { class: 'muted' }, 'Open this submission in Assets to inspect its file and metadata.'));
    },
  });
  stage.append(img);
  return el('div', { class: 'appr-file' },
    stage,
    el('div', { class: 'appr-file-actions' },
      el('span', { class: 'mono muted' }, a.subjectRef),
      el('a', { class: 'btn btn-sm', href: '#/catalog' }, 'Inspect submitted file in Assets')));
}

// One approval card, identical visual grammar in both sections — only the
// action affordance differs (inbox: act footer; requests: read-only).
// A brand page request: what would go public, and the page itself to open first.
// Approve stays off until the reviewer has opened the page, as it does for a file.
function brandPageReviewPanel(a, { actionable }) {
  const state = { token: false, onReady: null };
  const page = a.brandPage;
  const element = el('div', { class: 'appr-brand-page' },
    el('p', {}, `${page.name}, revision ${page.revision}: ${page.files} files, ${fmtBytes(page.size)}${page.held ? `, ${page.held} held back` : ''}.`),
    el('p', { class: 'mono bp-digest' }, `SHA-256 ${page.digest}`),
    el('p', {}, newTabLink(page.preview, actionable ? 'Open the page to review it' : 'Open the page', {
      class: 'link-btn',
      onclick: () => { state.token = true; state.onReady?.(); },
    })),
    actionable ? el('p', { class: 'muted' }, 'Approving makes this page public, even when this instance needs a sign-in.') : null);
  return { element, state };
}

function brandEditReviewPanel(a, { actionable }) {
  const state = { token: true, onReady: null };
  const edit = a.brandEdit;
  const lines = el('div', { class: 'bedit-lines' }, el('p', { class: 'muted' }, 'Loading what changed…'));
  void api(edit.detail).then(detail => lines.replaceChildren(...detail.lines.map(line => brandEditLine(el, line)))).catch(error => lines.replaceChildren(el('p', { class: 'form-err', role: 'status' }, error.message)));
  const element = el('div', { class: 'appr-brand-page' },
    el('p', {}, `Revision ${edit.revision}: ${edit.changes} ${edit.changes === 1 ? 'change' : 'changes'}.`), lines,
    el('p', { class: 'mono bp-digest' }, `SHA-256 ${edit.digest}`),
    actionable ? el('p', { class: 'muted' }, 'Approving changes the colours everyone on this instance draws with, with no redeploy.') : null);
  return { element, state };
}

function renderApprovalCard(a, { actionable, focused = false }) {
  const review = a.exportReview ? exportReviewPanel(a, { actionable }) : a.brandPage ? brandPageReviewPanel(a, { actionable }) : a.brandEdit ? brandEditReviewPanel(a, { actionable }) : null;
  const footer = actionable ? approvalFooter(a, review?.state) : null;
  return el('div', {
    class: focused ? 'appr-card is-focused-item' : 'appr-card',
    'data-approval-id': a.id,
    ...(focused ? { 'data-doc-anchor': 'true' } : {}),
  },
    el('div', { class: 'appr-head' },
      el('div', { class: 'appr-headmain' },
        // The subject path stays reachable on hover over the title.
        el('div', { class: 'appr-title', title: a.subjectRef && !a.exportReview && !a.brandPage && !a.brandEdit ? a.subjectRef : null }, a.title),
        el('div', { class: 'appr-meta' },
          [a.exportReview ? 'Exported file' : a.brandPage ? 'Brand page' : a.brandEdit ? 'Design system edit' : keyWords(a.subjectType),
            a.chainName,
            a.mine ? 'raised by you' : `raised by ${a.createdByName ?? a.createdBy}`,
            relTime(a.createdAt)].filter(Boolean).join(' · '))),
      stateChip(a.state)),
    review ? review.element : null,
    a.deliveryReview ? deliveryReviewSection(el, a, { fmtBytes, when }) : null,
    isCatalogSubmissionSubject(a) ? catalogSubmissionPreviewPanel(a) : null,
    namesToolOnly(a) ? noFileApprovalCallout(a, { actionable, onRequestPreview: footer?.requestReason }) : null,
    a.sourceReview ? el('div', { class: 'appr-meta' },
      el('p', {}, `${a.sourceReview.purpose} · ${a.sourceReview.target}`),
      ...a.sourceReview.files.map(file => el('p', { class: 'mono' }, `${file.assetId} · version ${file.version} · ${file.format} · SHA-256 ${file.sha256} `,
        el('a', { href: `/catalog/${file.assetId}/${encodeURIComponent(file.format)}?v=${file.version}`, download: `review-v${file.version}.${file.format}` }, 'Download reviewed original'))),
      el('p', { class: 'muted' }, 'Review covers this frozen source set. Source access, historical attributes and final delivery approval remain separate.')) : null,
    // The actionable inbox stays fully expanded; a request you've only raised
    // collapses its stepper behind a one-line progress summary (it's reference,
    // not something you act on) so "Your requests" scans at a glance.
    actionable
      ? renderStepper(a, { actionable })
      : el('details', { class: 'appr-steps', open: a.state === 'rejected' ? 'true' : null },
          el('summary', {}, a.state === 'approved' ? 'Approved, see the steps'
            : a.state === 'rejected' ? 'Rejected, see why'
            : a.state === 'withdrawn' ? 'Withdrawn, see the steps'
            : `In review, step ${Math.min(a.stepIndex + 1, stepsOf(a).length)} of ${stepsOf(a).length}`),
          renderStepper(a, { actionable })),
    footer ? footer.element : null);
}

export async function viewApprovals(main, params) {
  const focusId = params?.get?.('focus') || '';
  for (const url of approvalFileUrls) URL.revokeObjectURL(url);
  approvalFileUrls = [];
  const hasConvHelper = typeof renderReviewConversationCard === 'function' && typeof hasReviewConversationCapability === 'function';
  const sessionHasConv = hasConvHelper && hasReviewConversationCapability(session);
  const resp = await api(sessionHasConv ? '/api/v1/approvals?includeWaiting=1' : '/api/v1/approvals');
  const approvals = resp?.approvals ?? [];
  const useConversations = hasConvHelper && (sessionHasConv || hasReviewConversationCapability(resp));
  const canApproveItem = (a) => (typeof isItemApprovable === 'function' ? isItemApprovable(a) : (a.state === 'submitted' || a.state === 'in_review'));
  const inbox = approvals.filter((a) => a.relation === 'inbox' && canApproveItem(a));
  const waitingOnRequester = useConversations ? approvals.filter((a) => a.relation === 'waiting') : [];
  noteWaitingCount(approvals);
  // Open requests first: a member tracking a live request should not scan past
  // finished history to reach it (the server orders on createdAt alone, so the
  // one in-review row sorts last, under four resolved ones).
  const OPEN = new Set(['submitted', 'in_review', 'waiting_for_proof', 'changes_requested']);
  const mine = approvals.filter((a) => a.relation === 'mine')
    .sort((x, y) => (OPEN.has(y.state) ? 1 : 0) - (OPEN.has(x.state) ? 1 : 0));

  let directItem = null;
  if (focusId && !approvals.some((a) => a.id === focusId)) {
    directItem = await api(`/api/v1/approvals/${encodeURIComponent(focusId)}`).catch(() => null);
  }

  const renderCard = (a, { actionable, focused = false }) => {
    const card = useConversations
      ? renderReviewConversationCard(a, {
          el,
          api,
          toast,
          relTime,
          fmtBytes,
          when,
          brandEditLine: typeof brandEditLine === 'function' ? brandEditLine : undefined,
          objectUrls: approvalFileUrls,
          actionable,
          focused,
          onChanged: () => route(),
        })
      : renderApprovalCard(a, { actionable, focused });
    // Save queue scroll position only when leaving the queue view (not on focus/detail pages).
    if (!focusId && typeof saveQueuePosition === 'function') {
      card.addEventListener('click', (ev) => {
        const link = ev.target?.closest?.('a[href]');
        if (!link) return;
        saveQueuePosition({ focusId: a.id, scrollY: window.scrollY || 0, returnHref: '#/approvals' });
      });
    }
    return card;
  };

  const hdr = await activityHeader('Submissions, decisions and withdrawals per day.', [
    { key: 'a', label: 'Submitted', match: ['approval.submit'] },
    { key: 'b', label: 'Decided', match: ['approval.approve', 'approval.reject'] },
    { key: 'c', label: 'Withdrawn', match: ['approval.withdraw'] },
  ]);

  const savedPos = !focusId && typeof restoreQueuePosition === 'function' ? restoreQueuePosition() : null;
  const returnBanner = focusId
    ? el('div', { class: 'rv-return-bar' },
        el('a', {
          class: 'btn btn-sm',
          href: '#/approvals',
        }, 'Back to approvals queue'))
    : null;

  main.append(
    headingWithTip('h1', 'Approvals', 'Someone else always reviews your own requests.'),
    ...(returnBanner ? [returnBanner] : []),
    ...(directItem ? [el('div', { class: 'card' },
      el('h2', {}, 'Linked review'),
      el('div', { class: 'appr-list' }, renderCard(directItem, { actionable: directItem.relation === 'inbox' && canApproveItem(directItem), focused: true })))] : []),
    ...(hdr ? [hdr] : []),
    el('div', { class: 'card' },
      el('h2', {}, 'Waiting on you'),
      inbox.length
        ? el('div', { class: 'appr-list' }, ...inbox.map((a) => renderCard(a, { actionable: true, focused: Boolean(focusId && a.id === focusId) })))
        : el('p', { class: 'empty' }, 'Nothing needs your review right now.')),
    ...(waitingOnRequester.length ? [el('div', { class: 'card stack' },
      el('h2', {}, 'Waiting on requester'),
      el('div', { class: 'appr-list' }, ...waitingOnRequester.map((a) => renderCard(a, { actionable: false, focused: Boolean(focusId && a.id === focusId) }))))] : []),
    el('div', { class: 'card stack' },
      el('h2', {}, 'Your requests'),
      mine.length
        ? el('div', { class: 'appr-list' }, ...mine.map((a) => renderCard(a, { actionable: false, focused: Boolean(focusId && a.id === focusId) })))
        : el('p', { class: 'empty' }, 'You have not raised any approvals yet.')),
  );

  // Restore exact queue position on return when no explicit focus query is set.
  if (savedPos && (savedPos.focusId || savedPos.scrollY > 0)) {
    const targetCard = savedPos.focusId
      ? main.querySelector(`[data-approval-id="${CSS.escape ? CSS.escape(savedPos.focusId) : savedPos.focusId}"]`)
      : null;
    if (targetCard) targetCard.classList.add('is-focused-item');
    requestAnimationFrame(() => {
      if (savedPos.scrollY > 0 && typeof window.scrollTo === 'function') window.scrollTo(0, savedPos.scrollY);
      else if (targetCard) scrollIntoViewMotionSafe(targetCard);
    });
    if (typeof clearQueuePosition === 'function') clearQueuePosition();
  }
}

/** Humanise a message audience object into small chips instead of raw JSON.
 *  {} / no targeting → a single muted 'Everyone'; groups/shells/engine/users
 *  each become a readable chip. */
function humanizeAudience(a) {
  // "Everyone" is a deliberate no-constraint state — render it as a distinct
  // hollow chip so it sits on the same baseline as the constraint chips instead
  // of reading as stray plain text beside them.
  const everyone = () => el('span', { class: 'chips' }, el('span', { class: 'chip chip-all' }, 'Everyone'));
  if (!a || typeof a !== 'object') return everyone();
  const chips = [];
  for (const g of Array.isArray(a.groups) ? a.groups : []) chips.push(g);
  for (const s of Array.isArray(a.shells) ? a.shells : []) chips.push(`${s} shells`);
  if (a.maxEngine) chips.push(`engine ≤ ${a.maxEngine}`);
  const users = Array.isArray(a.users) ? a.users.length : 0;
  if (users) chips.push(`${users} ${users === 1 ? 'person' : 'people'}`);
  if (!chips.length) return everyone();
  return el('span', { class: 'chips' }, ...chips.map((c) => el('span', { class: 'chip' }, c)));
}

/** Severity as a status-dot so it reads at a glance like the Kind chip beside
 *  it — chrome accent for action, warning for blocking, neutral for info. */
function severityChip(sev) {
  const cls = sev === 'blocking' ? 'expired' : sev === 'action' ? 'review' : '';
  return el('span', { class: `status ${cls}`.trim() }, sev);
}

export async function viewMessages(main, params) {
  const focusId = params?.get?.('focus') || '';
  const { messages } = await api('/api/v1/messages');
  const sendErr = errSpan();
  const sendBtn = el('button', { class: 'primary' }, 'Send message');
  const form = el('form', { class: 'card', onsubmit: async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const audience = {};
    if (f.get('groups')) audience.groups = String(f.get('groups')).split(',').map((s) => s.trim()).filter(Boolean);
    if (f.get('shells')) audience.shells = String(f.get('shells')).split(',').map((s) => s.trim()).filter(Boolean);
    if (f.get('maxEngine')) audience.maxEngine = f.get('maxEngine');
    sendErr.textContent = '';
    sendBtn.disabled = true; // guard against double-posting the same broadcast
    try {
      await api('/api/v1/messages', { method: 'POST', body: {
        title: f.get('title'), body: f.get('body') || undefined,
        kind: f.get('kind'), severity: f.get('severity'), audience,
        endsAt: f.get('endsAt') ? new Date(String(f.get('endsAt'))).toISOString() : undefined,
      } });
      toast('Message sent');
      route();
    } catch (err) {
      sendErr.textContent = err.message;
      sendBtn.disabled = false;
    }
  } },
    field('Title', el('input', { name: 'title', required: 'true', maxlength: 200, placeholder: 'e.g. Brand pack v2026.3 is live' })),
    field('Body (optional)', el('textarea', { name: 'body', rows: 2 })),
    el('div', { class: 'formrow' },
      field('Kind', el('select', { name: 'kind' }, ...['announcement', 'upgrade', 'policy'].map((k) => el('option', {}, k)))),
      field('Severity', el('select', { name: 'severity' }, ...['info', 'action', 'blocking'].map((k) => el('option', {}, k)))),
      field('Groups', el('input', { name: 'groups', placeholder: 'marketing, brand-team' }), 'Leave blank to reach everyone, or enter comma-separated group names.'),
      field('Shells', el('input', { name: 'shells', placeholder: 'tauri, web' }), 'Optional comma-separated shell targets, such as tauri or web.'),
      field('Max engine version', el('input', { name: 'maxEngine', placeholder: '1.52.99' }), 'Only reach shells running this engine version or older.'),
      field('Ends', el('input', { name: 'endsAt', type: 'date' })),
    ),
    el('p', {}, sendBtn, sendErr),
  );
  const hdr = await activityHeader('Messages sent per day.', [
    { key: 'a', label: 'Sent', match: ['message.send'] },
  ]);
  main.append(
    headingWithTip('h1', 'Messages', 'Notices sent to people in their Lolly apps.'),
    ...(hdr ? [hdr] : []),
    // Lead with the sent-log; composing is a deliberate action one click away.
    el('div', { class: 'card stack' },
      el('h2', {}, 'Sent'),
      messages.length
        ? dataTable(
            ['Title', 'Kind', 'Severity', 'Audience', { label: 'Seen by', num: true }],
            messages.map((m) => el('tr', {
              'data-message-id': m.id,
              class: focusId && m.id === focusId ? 'is-focused-item' : null,
              ...(focusId && m.id === focusId ? { 'data-doc-anchor': 'true' } : {}),
            },
              el('td', {}, m.title),
              el('td', {}, el('span', { class: 'chip' }, m.kind)),
              el('td', {}, severityChip(m.severity)),
              el('td', {}, humanizeAudience(m.audience)),
              numCell(m.acks))), { sortable: true, filter: messages.length > 8 })
        : el('p', { class: 'empty' }, 'No messages sent yet.')),
    el('details', { class: 'compose-section', open: messages.length === 0 ? 'true' : null },
      el('summary', {}, el('span', { class: 'section-h' }, 'Send a message')),
      form),
  );
}

export async function viewAudit(main, params) {
  if (params?.has('team') || params?.has('snapshot')) return renderTeamAudit(main, params, { el, api, canAction });
  const before = Number(params?.get?.('before') ?? 0) || 0;
  const filters = new URLSearchParams();
  for (const key of ['actor', 'action', 'subject', 'since', 'until']) if (params?.get?.(key)) filters.set(key, params.get(key));
  const query = new URLSearchParams(filters); query.set('limit', '60'); if (before) query.set('before', String(before));
  const { chain, total, matched, events, nextBefore } = await api(`/api/v1/audit?${query}`);
  const href = before => { const query = new URLSearchParams(filters); if (before) query.set('before', String(before)); return `#/audit?${query}`; };
  const controls = Object.fromEntries(['actor', 'action', 'subject', 'since', 'until'].map(key => [key,
    el('input', { name: key, type: key === 'since' || key === 'until' ? 'date' : 'text',
      value: key === 'since' || key === 'until' ? (filters.get(key) ?? '').slice(0, 10) : filters.get(key) ?? '' })]));
  const hasSecondaryAuditFilters = Boolean(filters.get('subject') || filters.get('since') || filters.get('until'));
  const search = el('form', { class: 'card audit-filters-card', onsubmit: event => {
    event.preventDefault(); const query = new URLSearchParams();
    for (const [key, input] of Object.entries(controls)) if (input.value.trim()) query.set(key,
      key === 'since' ? `${input.value}T00:00:00.000Z` : key === 'until' ? `${input.value}T23:59:59.999Z` : input.value.trim());
    location.hash = `#/audit?${query}`;
  } },
    headingWithTip('h2', 'Filter audit history', 'Match exact actor IDs, action keys, subjects, or UTC date ranges across the full history.'),
    el('div', { class: 'formrow' },
      field('Actor ID (exact)', controls.actor),
      field('Action (exact)', controls.action)),
    el('details', { class: 'ov-section filters-more', open: hasSecondaryAuditFilters ? 'true' : null },
      el('summary', {}, el('span', { class: 'detail-h section-h' }, hasSecondaryAuditFilters ? 'Subject & UTC date range (active)' : 'Subject & UTC date range')),
      el('div', { class: 'formrow' },
        field('Subject (exact)', controls.subject),
        field('From (UTC)', controls.since),
        field('Through (UTC)', controls.until))),
    el('p', {}, el('button', { type: 'submit', class: 'primary' }, 'Search'), ' ', el('a', { href: '#/audit' }, 'Clear filters')));
  const pager = el('p', { class: 'sub' },
    before ? el('a', { href: href(0) }, '← Newest') : null,
    before && nextBefore ? ' · ' : null,
    nextBefore ? el('a', { href: href(nextBefore) }, 'Older events →') : null);
  // A retired-key boundary (server/src/audit/retire.ts): the older rows were
  // MAC'd under a session secret since rotated away. The chain still links
  // through them, so it reads intact and says how many and up to when.
  const retiredNote = chain.retiredKeyRows
    ? ` (${fmt(chain.retiredKeyRows)} ${chain.retiredKeyRows === 1 ? 'row' : 'rows'} signed with a retired key before ${new Date(chain.retiredBefore).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })})`
    : '';
  // Rows written before keyed signatures existed carry none. Only leading rows
  // may (a later one without a signature breaks the chain), but say how many.
  const unkeyedNote = chain.unkeyed
    ? ` · ${fmt(chain.unkeyed)} early ${chain.unkeyed === 1 ? 'entry carries' : 'entries carry'} no signature`
    : '';
  const strip = el('div', { class: 'chain', role: 'img', 'aria-label': `audit chain, ${total} events, ${chain.ok ? `intact${retiredNote}${unkeyedNote}` : `broken at ${chain.badSeq}`}` },
    ...events.map((evt) => {
      let tipHtml = '';
      return el('div', {
        class: `seg${chain.ok === false && evt.seq >= (chain.badSeq ?? 0) ? ' bad' : ''}`,
        onmousemove: (e) => {
          if (!tipHtml) tipHtml = `<div class="t-title">#${evt.seq} · ${when(evt.at)}</div><div>${evt.actor}</div><div><b>${evt.action}</b> → ${evt.subject}</div>`;
          showTip(e, tipHtml);
        },
        onmouseleave: hideTip,
      });
    }));
  const hdr = await activityHeader('Every audited event per day, all actions.', [
    { key: 'a', label: 'Events', match: ['*'] },
  ]);
  main.append(
    headingWithTip('h1', 'Audit', 'A tamper-evident record of every governed action. Entries are added and never edited or deleted.'),
    el('a', { class: 'btn', href: '#/home?task=audit-team' }, 'Audit a team'),
    el('div', { class: 'card audit-health-card' },
      el('div', { class: 'heading-with-tip' },
        el('div', { class: 'chain-badge' },
          chain.ok ? el('span', { class: 'ok' }, `● Chain intact${retiredNote}${unkeyedNote}`) : el('span', { class: 'broken' }, `● Chain broken at #${chain.badSeq}`),
          el('span', {}, ` · ${fmt(total)} events, ${before ? `${events.length} older than #${before}` : `latest ${events.length}`} shown`)),
        helpTip([
          'Each entry is stamped with a cryptographic hash computed from its own contents plus the hash of the entry before it, linking every entry back to a fixed genesis value.',
          'Changing, deleting or reordering any past entry breaks every hash after it. Chain intact means no entry has been altered since it was written; Chain broken at #N pinpoints the first mismatch.',
          'To detect truncation by someone with direct database access, record the latest head hash externally via GET /api/v1/audit/head or lw audit head.',
          'Each entry also carries a keyed signature derived from the session secret; rotated secrets are pinned by a signed retired-key boundary entry.',
        ], 'hash-chained integrity')),
      strip),
    search,
    ...(hdr ? [hdr] : []),
    el('div', { class: 'card stack' },
      el('div', { class: 'list-bar' },
        el('h2', { class: 'flush' }, 'Events'),
        el('span', { class: 'muted' }, `${matched ?? total} matching · ${events.length} on this page`)),
      pager,
      dataTable(
        [{ label: '#', num: true, w: '1%' }, { label: 'When', sort: 'date' }, 'Actor', 'Action', 'Subject', { label: 'Hash', sort: false }],
        events.slice().reverse().map((evt) => el('tr', {},
          numCell(evt.seq),
          whenCell(evt.at),
          el('td', {}, evt.actor),
          el('td', {}, evt.action),
          el('td', {}, evt.subject),
          el('td', { class: 'mono', title: evt.hash }, evt.hash.slice(0, 12)))), { sortable: true, filter: false })),
  );
}
