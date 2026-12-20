// SPDX-License-Identifier: MPL-2.0
/**
 * Support desk view for Lolly Work console (#/support and #/support?ref=...).
 *
 * Plan 87 ("Help one person finish their task"):
 *   - Read-only permission explanation with sample context (no silent impersonation).
 *   - Masked identity check with accessible spoken description.
 *   - Three focused questions: access, denied, and missing export.
 *   - Separate copyable safe reply preview (in the person's language, never
 *     auto-sent) and private diagnostic reference (grants no authority,
 *     rechecks current permissions on reopen).
 *   - Permitted fixes routed through existing authorised actions with explicit
 *     confirmation, audience review and audit reason.
 */
import { wireCopyFeedback } from './spotlight.js';

export const SUPPORT_QUESTIONS = Object.freeze([
  Object.freeze({
    id: 'access',
    label: 'I cannot open the campaign',
    hint: 'Check account mismatch, disabled account, expired invite, pending request or project access.',
  }),
  Object.freeze({
    id: 'denied',
    label: 'Why was I denied?',
    hint: 'Check conflicting policy rules, partner programme scope, role limits or pending approval.',
  }),
  Object.freeze({
    id: 'export',
    label: 'My export disappeared',
    hint: 'Check server render receipts, expired downloads, pending deliveries or local-only device limits.',
  }),
]);

export const SUPPORT_LANGUAGES = Object.freeze([
  Object.freeze({ code: 'en', label: 'English' }),
  Object.freeze({ code: 'de', label: 'Deutsch' }),
  Object.freeze({ code: 'fr', label: 'Français' }),
  Object.freeze({ code: 'es', label: 'Español' }),
  Object.freeze({ code: 'ar', label: 'العربية (RTL)' }),
]);

const TIER_LABELS = Object.freeze({
  operator: 'Workspace operator',
  delegated: 'Delegated helper',
  'support-only': 'Support-only (read-only)',
});

function maskedSpan(el, masked, spoken) {
  if (!masked) return el('span', { class: 'muted' }, 'Not specified');
  return el('span', { class: 'support-masked' },
    el('span', { 'aria-hidden': 'true', class: 'mono' }, masked),
    spoken ? el('span', { class: 'sr-only' }, spoken) : null);
}

/**
 * Render the focused Support desk view into `main`.
 */
export async function renderSupportDeskView(main, params = new URLSearchParams(), deps = {}) {
  const {
    el,
    api,
    instanceName = 'Lolly Work',
    announce = () => {},
    toast = () => {},
    navigate = () => {},
  } = deps;

  if (typeof el !== 'function' || typeof api !== 'function') {
    throw new Error('renderSupportDeskView requires el and api dependencies');
  }

  let caps = null;
  try {
    caps = await api('/api/v1/support/capabilities');
  } catch (err) {
    const denied = err && (err.status === 403 || err.code === 'FORBIDDEN');
    main.replaceChildren(
      el('header', { class: 'home-header' },
        el('div', { class: 'home-meta' }, el('span', { class: 'home-instance' }, instanceName)),
        el('h1', { class: 'flush' }, 'Support desk')),
      el('section', {
        class: 'card stack support-state-card',
        role: 'alert',
        'data-support-state': denied ? 'denied' : 'unavailable',
      },
      el('p', { class: 'sub flush' }, denied
        ? 'Your current role does not have access to the support desk.'
        : 'Support diagnostics are currently unavailable. Try again in a moment.'),
      el('div', { class: 'support-actions-row' },
        el('a', { class: 'btn', href: '#/home' }, 'Back to Home'))),
    );
    return;
  }

  const initialRef = params?.get('ref') || params?.get('reference') || '';
  const initialQuestion = SUPPORT_QUESTIONS.some((q) => q.id === params?.get('question'))
    ? params.get('question')
    : 'access';

  const state = {
    question: initialQuestion,
    reference: initialRef,
    activeCaseRef: initialRef.startsWith('sup1_') ? initialRef : '',
    userId: params?.get('userId') || '',
    accessRequestId: params?.get('accessRequestId') || '',
    email: params?.get('email') || '',
    signedInEmail: params?.get('signedInEmail') || '',
    projectId: params?.get('projectId') || '',
    campaignId: params?.get('campaignId') || '',
    renderId: params?.get('renderId') || '',
    deliveryId: params?.get('deliveryId') || '',
    action: params?.get('action') || '',
    toolId: params?.get('toolId') || '',
    programmeId: params?.get('programmeId') || '',
    language: params?.get('language') || 'en',
    localDeviceHint: params?.get('localDeviceHint') === 'true',
    explanation: null,
    error: '',
    busy: false,
    lookupItems: [],
    lookupNote: '',
    tried: [],
    handoffResult: null,
    repairNotice: '',
  };

  const resultsHost = el('div', { class: 'stack support-results-host' });
  const lookupHost = el('div', { class: 'support-lookup-results' });

  const tierLabel = TIER_LABELS[caps.tier] || 'Support';

  function resetCaseContext() {
    state.activeCaseRef = '';
    state.tried = [];
    state.handoffResult = null;
    state.repairNotice = '';
  }

  function buildExplainPayload() {
    const payload = {
      question: state.question,
      language: state.language,
    };
    if (state.reference.trim()) payload.reference = state.reference.trim();
    if (state.userId.trim()) payload.userId = state.userId.trim();
    if (state.accessRequestId.trim()) payload.accessRequestId = state.accessRequestId.trim();
    if (state.email.trim()) payload.email = state.email.trim();
    if (state.signedInEmail.trim()) payload.signedInEmail = state.signedInEmail.trim();
    if (state.projectId.trim()) payload.projectId = state.projectId.trim();
    if (state.campaignId.trim()) payload.campaignId = state.campaignId.trim();
    if (state.renderId.trim()) payload.renderId = state.renderId.trim();
    if (state.deliveryId.trim()) payload.deliveryId = state.deliveryId.trim();
    if (state.action.trim()) payload.action = state.action.trim();
    if (state.toolId.trim()) payload.toolId = state.toolId.trim();
    if (state.programmeId.trim()) payload.programmeId = state.programmeId.trim();
    if (state.localDeviceHint) payload.localDeviceHint = true;
    return payload;
  }

  async function runExplain(useCaseRef = false) {
    state.busy = true;
    state.error = '';
    state.repairNotice = '';
    renderResults();
    try {
      const refForRecheck = useCaseRef
        ? (state.activeCaseRef || (state.reference.trim().startsWith('sup1_') ? state.reference.trim() : ''))
        : '';
      if (useCaseRef && refForRecheck) {
        const qs = new URLSearchParams({ question: state.question, language: state.language });
        state.explanation = await api(`/api/v1/support/cases/${encodeURIComponent(refForRecheck)}?${qs.toString()}`);
      } else {
        state.explanation = await api('/api/v1/support/explain', {
          method: 'POST',
          body: buildExplainPayload(),
        });
      }
      state.activeCaseRef = state.explanation?.diagnosticReference?.code || '';
      state.tried.push(`Checked "${state.question}" (${state.explanation?.primaryCause?.code ?? 'done'})`);
      announce(`Support check finished: ${state.explanation?.primaryCause?.title ?? 'complete'}`);
    } catch (err) {
      state.explanation = null;
      state.error = err?.message || 'Could not evaluate this support case.';
      announce(state.error);
    } finally {
      state.busy = false;
      renderResults();
    }
  }

  async function runLookup(query) {
    const q = String(query ?? '').trim();
    if (q.length < 2) {
      state.lookupItems = [];
      state.lookupNote = '';
      renderLookup();
      return;
    }
    try {
      const resp = await api(`/api/v1/support/lookup?q=${encodeURIComponent(q)}`);
      state.lookupItems = Array.isArray(resp?.items) ? resp.items : [];
      state.lookupNote = resp?.scopeNote || '';
    } catch (err) {
      state.lookupItems = [];
      state.lookupNote = err?.message || 'Lookup unavailable.';
    }
    renderLookup();
  }

  function renderLookup() {
    if (!state.lookupItems.length && !state.lookupNote) {
      lookupHost.replaceChildren();
      return;
    }
    lookupHost.replaceChildren(
      state.lookupNote ? el('p', { class: 'muted flush support-scope-note' }, state.lookupNote) : null,
      state.lookupItems.length
        ? el('ul', { class: 'support-lookup-list' },
            ...state.lookupItems.map((item) =>
              el('li', {},
                el('button', {
                  type: 'button',
                  class: 'btn support-lookup-btn',
                  'data-lookup-kind': item.kind,
                  'data-lookup-id': item.id,
                  onclick: () => {
                    // Clear stale case state, tried history and prior handoff
                    // output so selecting a new lookup match never carries over
                    // context from a previous person/case.
                    resetCaseContext();
                    state.reference = item.params?.reference || '';
                    state.userId = item.params?.userId || '';
                    state.accessRequestId = item.params?.accessRequestId || '';
                    state.email = '';
                    state.signedInEmail = '';
                    state.projectId = item.params?.projectId || '';
                    state.campaignId = '';
                    state.renderId = '';
                    state.deliveryId = '';
                    state.programmeId = item.params?.programmeId || '';
                    if (item.params?.question) state.question = item.params.question;
                    state.lookupItems = [];
                    state.lookupNote = '';
                    renderLookup();
                    syncInputs();
                    void runExplain(Boolean(item.params?.reference));
                  },
                },
                el('span', { class: 'chip' }, item.kind),
                el('strong', {}, item.label),
                item.maskedIdentity ? el('span', { class: 'muted mono' }, item.maskedIdentity) : null,
                el('span', { class: 'muted' }, item.detail)))))
        : null,
    );
  }

  function renderPermittedFix(exp) {
    const fix = exp.permittedFix;
    if (!fix) {
      return el('section', { class: 'card stack support-handoff-only', 'data-support-fix': 'none' },
        el('h2', { class: 'flush' }, 'Who can help'),
        el('p', { class: 'sub flush' }, 'Your current role is read-only for this issue and cannot grant access or modify accounts.'),
        el('p', { class: 'flush' }, el('strong', {}, 'Next owner: '), exp.agentView.whoCanHelp));
    }

    let confirmed = false;
    let reviewed = !fix.requiresAudienceReview;
    let reasonText = '';
    const errNode = el('p', { class: 'policy-warning flush', role: 'alert' });
    errNode.hidden = true;

    const submitBtn = el('button', {
      type: 'button',
      class: 'btn primary',
      onclick: async () => {
        if (!confirmed || (fix.requiresAudienceReview && !reviewed) || !reasonText.trim()) {
          errNode.textContent = 'Confirm the action, review the audience and enter an audit reason before applying.';
          errNode.hidden = false;
          return;
        }
        errNode.hidden = true;
        submitBtn.disabled = true;
        try {
          const resp = await api('/api/v1/support/repair', {
            method: 'POST',
            body: {
              action: fix.action,
              targetId: fix.targetId,
              confirm: true,
              reviewedAudience: reviewed,
              reason: reasonText.trim(),
              ...(fix.role ? { role: fix.role } : {}),
              reference: exp.diagnosticReference.code,
            },
          });
          state.tried.push(`Applied authorised fix: ${fix.label}`);
          state.repairNotice = `Applied "${fix.label}" and rechecked live permissions.`;
          if (resp?.recheck) {
            state.explanation = resp.recheck;
            state.activeCaseRef = resp.recheck.diagnosticReference?.code || '';
          }
          toast(state.repairNotice);
          renderResults();
        } catch (err) {
          errNode.textContent = err?.message || 'Repair could not be completed.';
          errNode.hidden = false;
          submitBtn.disabled = false;
        }
      },
    }, fix.label);

    return el('section', { class: 'card stack support-fix-card', 'data-support-fix': fix.action },
      el('div', { class: 'support-section-head' },
        el('h2', { class: 'flush' }, `Permitted fix: ${fix.label}`),
        el('span', { class: 'chip' }, 'Confirmation required')),
      el('p', { class: 'sub flush' }, fix.description),
      fix.audienceSummary?.length
        ? el('div', { class: 'support-audience-box' },
            el('p', { class: 'muted flush' }, 'Current audience review'),
            el('ul', { class: 'support-bullet-list' }, ...fix.audienceSummary.map((line) => el('li', {}, line))))
        : null,
      el('label', { class: 'support-field' },
        el('span', {}, 'Audit reason (recorded with actor and outcome)'),
        el('input', {
          type: 'text',
          class: 'field-input',
          placeholder: 'e.g. Ticket #1042 — partner requested fresh invite',
          maxlength: '280',
          oninput: (ev) => { reasonText = ev.currentTarget.value; },
        })),
      fix.requiresAudienceReview
        ? el('label', { class: 'support-check-row' },
            el('input', {
              type: 'checkbox',
              class: 'field-check',
              onchange: (ev) => { reviewed = Boolean(ev.currentTarget.checked); },
            }),
            el('span', {}, 'I reviewed the current audience and scope above.'))
        : null,
      el('label', { class: 'support-check-row' },
        el('input', {
          type: 'checkbox',
          class: 'field-check',
          onchange: (ev) => { confirmed = Boolean(ev.currentTarget.checked); },
        }),
        el('span', {}, `I confirm running "${fix.label}" through the authorised server action.`)),
      errNode,
      el('div', { class: 'support-actions-row' }, submitBtn));
  }

  function renderResults() {
    if (state.busy) {
      resultsHost.replaceChildren(
        el('div', { class: 'card', role: 'status', 'aria-busy': 'true' },
          el('p', { class: 'sub flush' }, 'Evaluating live permissions and receipts…')));
      return;
    }
    if (state.error) {
      resultsHost.replaceChildren(
        el('div', { class: 'card support-state-card', role: 'alert', 'data-support-state': 'error' },
          el('p', { class: 'sub flush' }, state.error)));
      return;
    }
    const exp = state.explanation;
    if (!exp) {
      resultsHost.replaceChildren(
        el('div', { class: 'card' },
          el('p', { class: 'sub flush' }, 'Pick one of the three questions above and provide a reference, masked identity or project id to inspect live permissions safely.')));
      return;
    }

    const copyReplyBtn = el('button', { type: 'button', class: 'btn primary support-copy-reply' }, 'Copy reply');
    wireCopyFeedback(copyReplyBtn, () => exp.safeReply.text, {
      idleLabel: 'Copy reply',
      copiedLabel: 'Copied \u2713',
      message: 'Safe reply copied (never sent automatically)',
      toast,
    });

    const copyRefBtn = el('button', { type: 'button', class: 'btn support-copy-ref' }, 'Copy reference');
    wireCopyFeedback(copyRefBtn, () => exp.diagnosticReference.code, {
      idleLabel: 'Copy reference',
      copiedLabel: 'Copied \u2713',
      message: 'Private diagnostic reference copied',
      toast,
    });

    const recheckBtn = el('button', {
      type: 'button',
      class: 'btn support-recheck-btn',
      onclick: () => void runExplain(true),
    }, 'Recheck now');

    let closeNote = '';
    const handoffStatusHost = el('div', { class: 'stack' });
    if (state.handoffResult) {
      const copyHandoffBtn = el('button', { type: 'button', class: 'btn' }, 'Copy handoff note');
      wireCopyFeedback(copyHandoffBtn, () => state.handoffResult.handoffSummary, {
        idleLabel: 'Copy handoff note',
        copiedLabel: 'Copied \u2713',
        message: 'Handoff summary copied',
        toast,
      });
      handoffStatusHost.replaceChildren(
        el('div', { class: 'support-handoff-summary', role: 'status' },
          el('pre', { class: 'support-pre' }, state.handoffResult.handoffSummary),
          copyHandoffBtn));
    }

    const recordOutcome = async (status) => {
      try {
        const res = await api('/api/v1/support/handoff', {
          method: 'POST',
          body: {
            status,
            reference: exp.diagnosticReference.code,
            tried: state.tried,
            reason: closeNote.trim() || undefined,
            nextOwner: exp.agentView.whoCanHelp,
          },
        });
        state.handoffResult = res;
        toast(status === 'resolved' ? 'Resolution recorded' : 'Handoff recorded');
        renderResults();
      } catch (err) {
        toast(err?.message || 'Could not record outcome');
      }
    };

    resultsHost.replaceChildren(
      state.repairNotice
        ? el('div', { class: 'card support-notice-ok', role: 'status' }, state.repairNotice)
        : null,

      // 1. Primary explanation + masked identity check + sample context
      el('section', { class: 'card stack support-explanation-card', 'data-outcome': exp.outcome, 'data-primary-cause': exp.primaryCause.code },
        el('div', { class: 'support-section-head' },
          el('h2', { class: 'flush' }, exp.primaryCause.title),
          el('span', { class: `chip support-outcome--${exp.outcome}` }, exp.outcome)),
        el('p', { class: 'flush' }, exp.primaryCause.detail),
        el('div', { class: 'support-sample-banner', role: 'note' },
          el('strong', {}, 'Read-only sample context · No impersonation'),
          el('span', { class: 'muted' }, ` ${exp.sampleContext.sampleNote}`)),
        el('dl', { class: 'home-facts' },
          el('dt', {}, 'Masked identity'),
          el('dd', {}, maskedSpan(el, exp.identityCheck.maskedTarget, exp.identityCheck.maskedTargetSpoken)),
          ...(exp.identityCheck.maskedSignedIn
            ? [
                el('dt', {}, 'Signed in as'),
                el('dd', {}, maskedSpan(el, exp.identityCheck.maskedSignedIn, exp.identityCheck.maskedSignedInSpoken)),
              ]
            : []),
          el('dt', {}, 'Account status'),
          el('dd', {}, exp.identityCheck.accountStatus),
          el('dt', {}, 'Requested action'),
          el('dd', {}, exp.sampleContext.requestedAction),
          ...(exp.sampleContext.projectLabel
            ? [el('dt', {}, 'Project / Campaign'), el('dd', {}, exp.sampleContext.projectLabel)]
            : []),
          ...(exp.identityCheck.programmes.length
            ? [
                el('dt', {}, 'Partner programmes'),
                el('dd', {}, exp.identityCheck.programmes.map((p) => `${p.name}${p.companyName ? ` (${p.companyName})` : ''} [${p.status}]`).join(', ')),
              ]
            : []),
          el('dt', {}, 'Who can help'),
          el('dd', {}, exp.agentView.whoCanHelp)),

        exp.reasonTree.length > 1
          ? el('div', { class: 'support-reason-tree' },
              el('h3', { class: 'flush' }, 'Reason tree'),
              el('ul', { class: 'support-bullet-list' },
                ...exp.reasonTree.map((node) =>
                  el('li', {}, el('strong', {}, `${node.title}: `), node.detail))))
          : null,

        exp.knowledgeLimits?.length
          ? el('div', { class: 'support-limits-box', role: 'note' },
              el('strong', {}, 'Limits of Lolly Work’s knowledge'),
              el('ul', { class: 'support-bullet-list' }, ...exp.knowledgeLimits.map((lim) => el('li', {}, lim))))
          : null),

      // 2. Permitted fix OR read-only escalation
      renderPermittedFix(exp),

      // 3. Separate copyable safe reply preview (NEVER auto-sent)
      el('section', { class: 'card stack support-reply-card', 'aria-label': 'Safe reply preview' },
        el('div', { class: 'support-section-head' },
          el('h2', { class: 'flush' }, 'Safe reply preview'),
          el('span', { class: 'chip' }, `${exp.safeReply.language.toUpperCase()} · manual send only`)),
        el('p', { class: 'muted flush' }, 'Signed links, tokens, secrets and hidden details are stripped. Lolly Work never sends this reply automatically.'),
        el('blockquote', {
          class: 'support-reply-preview',
          dir: exp.safeReply.direction,
          lang: exp.safeReply.language,
        }, exp.safeReply.text),
        el('div', { class: 'support-actions-row' }, copyReplyBtn)),

      // 4. Separate private diagnostic reference (grants NO authority)
      el('section', { class: 'card stack support-ref-card', 'aria-label': 'Private diagnostic reference' },
        el('div', { class: 'support-section-head' },
          el('h2', { class: 'flush' }, 'Private diagnostic reference'),
          el('span', { class: 'chip' }, 'Grants no authority')),
        el('p', { class: 'muted flush' }, exp.diagnosticReference.summary),
        el('code', { class: 'support-ref-code mono' }, exp.diagnosticReference.code),
        el('div', { class: 'support-actions-row' }, copyRefBtn, recheckBtn)),

      // 5. Close interaction: Recheck, Resolved or Handoff
      el('section', { class: 'card stack support-close-card', 'aria-label': 'Finish support interaction' },
        el('h2', { class: 'flush' }, 'Finish or hand off'),
        el('label', { class: 'support-field' },
          el('span', {}, 'Optional internal note (for audit trail and handoff)'),
          el('input', {
            type: 'text',
            class: 'field-input',
            placeholder: 'What was checked or handed off…',
            maxlength: '280',
            oninput: (ev) => { closeNote = ev.currentTarget.value; },
          })),
        el('div', { class: 'support-actions-row' },
          el('button', { type: 'button', class: 'btn', onclick: () => void runExplain(true) }, 'Recheck'),
          el('button', { type: 'button', class: 'btn primary', onclick: () => void recordOutcome('resolved') }, 'Mark resolved'),
          el('button', { type: 'button', class: 'btn', onclick: () => void recordOutcome('handoff') }, 'Record handoff')),
        handoffStatusHost),
    );
  }

  // Inputs
  const refInput = el('input', {
    type: 'text',
    class: 'field-input',
    value: state.reference,
    placeholder: 'Case reference (sup1_…), invite/request/render/delivery id, or search…',
    oninput: (ev) => {
      state.reference = ev.currentTarget.value;
      resetCaseContext();
      state.userId = '';
      state.accessRequestId = '';
      void runLookup(state.reference);
    },
  });
  const emailInput = el('input', {
    type: 'email',
    class: 'field-input',
    value: state.email,
    placeholder: 'Invited or target email (masked in output)',
    oninput: (ev) => {
      state.email = ev.currentTarget.value;
      resetCaseContext();
      state.userId = '';
      state.accessRequestId = '';
    },
  });
  const signedInInput = el('input', {
    type: 'email',
    class: 'field-input',
    value: state.signedInEmail,
    placeholder: 'Email the person is currently signed in with (optional)',
    oninput: (ev) => {
      state.signedInEmail = ev.currentTarget.value;
      resetCaseContext();
    },
  });
  const projectInput = el('input', {
    type: 'text',
    class: 'field-input',
    value: state.projectId,
    placeholder: 'Project id (optional)',
    oninput: (ev) => {
      state.projectId = ev.currentTarget.value;
      resetCaseContext();
    },
  });
  const renderInput = el('input', {
    type: 'text',
    class: 'field-input',
    value: state.renderId,
    placeholder: 'Render or delivery id (optional)',
    oninput: (ev) => {
      const val = ev.currentTarget.value.trim();
      resetCaseContext();
      if (val.startsWith('dlv_')) {
        state.deliveryId = val;
        state.renderId = '';
      } else {
        state.renderId = val;
        state.deliveryId = '';
      }
    },
  });
  const langSelect = el('select', {
    class: 'field-select',
    onchange: (ev) => {
      state.language = ev.currentTarget.value;
      if (state.explanation) void runExplain(Boolean(state.activeCaseRef));
    },
  }, ...SUPPORT_LANGUAGES.map((l) => el('option', { value: l.code, selected: l.code === state.language ? 'selected' : null }, l.label)));

  function syncInputs() {
    refInput.value = state.reference;
    emailInput.value = state.email;
    signedInInput.value = state.signedInEmail;
    projectInput.value = state.projectId;
    renderInput.value = state.renderId || state.deliveryId;
    langSelect.value = state.language;
  }

  const questionButtons = new Map();
  const questionBar = el('div', { class: 'support-question-bar', role: 'group', 'aria-label': 'Support question' },
    ...SUPPORT_QUESTIONS.map((q) => {
      const btn = el('button', {
        type: 'button',
        class: `btn support-q-btn${q.id === state.question ? ' primary' : ''}`,
        'aria-pressed': q.id === state.question ? 'true' : 'false',
        'data-question': q.id,
        onclick: () => {
          state.question = q.id;
          for (const [id, b] of questionButtons) {
            const active = id === q.id;
            b.classList.toggle('primary', active);
            b.setAttribute('aria-pressed', active ? 'true' : 'false');
          }
        },
      }, q.label);
      questionButtons.set(q.id, btn);
      return btn;
    }));

  const form = el('form', {
    class: 'card stack support-form',
    onsubmit: (ev) => {
      ev.preventDefault();
      void runExplain(false);
    },
  },
  el('h2', { class: 'flush' }, '1. Pick the person’s question'),
  questionBar,
  el('div', { class: 'support-input-grid' },
    el('label', { class: 'support-field' }, el('span', {}, 'Reference or lookup'), refInput),
    el('label', { class: 'support-field' }, el('span', {}, 'Target email'), emailInput),
    el('label', { class: 'support-field' }, el('span', {}, 'Currently signed-in email'), signedInInput),
    el('label', { class: 'support-field' }, el('span', {}, 'Project id'), projectInput),
    el('label', { class: 'support-field' }, el('span', {}, 'Render or delivery id'), renderInput),
    el('label', { class: 'support-field' }, el('span', {}, 'Reply language'), langSelect)),
  lookupHost,
  el('div', { class: 'support-actions-row' },
    el('button', { type: 'submit', class: 'btn primary support-run-btn' }, 'Explain what happened'),
    el('button', {
      type: 'button',
      class: 'btn',
      onclick: () => { navigate('#/home'); },
    }, 'Back to Home')));

  main.replaceChildren(
    el('header', { class: 'home-header' },
      el('div', { class: 'home-meta' },
        el('span', { class: 'home-instance' }, instanceName),
        el('span', { class: 'chip home-role-chip' }, tierLabel)),
      el('h1', { class: 'flush' }, 'Help one person finish their task'),
      el('p', { class: 'sub flush' }, 'Read-only permission and receipt explanation with sample context. No silent impersonation and no automatic messages.')),
    form,
    resultsHost,
  );

  renderResults();
  if (initialRef) {
    await runExplain(initialRef.startsWith('sup1_'));
  }
}
