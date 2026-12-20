// SPDX-License-Identifier: MPL-2.0
/**
 * Plan 90: Safe setup, useful health and recovery console module.
 *
 * Keeps setup optional and skipped when ready (or for delegated admins with
 * scoped tasks), answers the four plain health questions with narrow alerts and
 * collapsed healthy detail, previews policy impact with lockout/conflict guards
 * and documented rollback, and presents honest recovery + redacted diagnostics.
 */
import { classifyLoadError } from './home-tasks.js';
import { wireCopyFeedback } from './spotlight.js';

const STATUS_LABELS = {
  healthy: 'Healthy',
  degraded: 'Degraded',
  failed: 'Failed',
  unknown: 'Unknown',
  stale: 'Stale',
  disabled: 'Disabled',
};

const STATUS_TONES = {
  healthy: 'good',
  degraded: 'warning',
  failed: 'critical',
  unknown: 'muted',
  stale: 'warning',
  disabled: 'muted',
};

function fmtTime(iso) {
  if (!iso) return 'Not checked yet';
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return 'Unknown time';
  return new Date(parsed).toLocaleString();
}

function statusChip(el, status, customLabel) {
  const tone = STATUS_TONES[status] ?? 'muted';
  const text = customLabel ?? STATUS_LABELS[status] ?? String(status || 'Unknown');
  return el('span', { class: `oc-chip oc-tone--${tone}`, 'data-oc-status': status }, text);
}

/**
 * Render the readiness & guarded setup panel.
 * - Skips setup completely when the instance is ready or caller has a delegated task.
 * - On an unready instance for an owner, renders the short app-admin checklist,
 *   synthetic test output trigger (requiring explicit write intent), and a separate
 *   list of host-administrator steps + collapsed optional providers.
 */
export async function renderReadinessSetupPanel(host, deps = {}) {
  const { el, api, toast = () => {}, onSkipAdvanced, navigator: nav = typeof navigator !== 'undefined' ? navigator : null } = deps;
  const section = el('section', { class: 'oc-readiness stack', 'aria-label': 'Instance readiness' });
  host.append(section);

  let data;
  try {
    data = await api('/api/v1/system/readiness');
  } catch (err) {
    const info = classifyLoadError(err, nav);
    section.append(
      el('div', { class: 'card oc-alert-card oc-tone--warning', role: 'alert', 'data-oc-state': info.status },
        el('strong', {}, info.status === 'offline' ? 'Offline: readiness could not be checked' : 'Readiness unavailable'),
        el('p', { class: 'sub flush' }, info.message)),
    );
    return { skipped: false, error: info, element: section };
  }

  if (data?.skipSetup) {
    const isDelegated = data.reason === 'delegated-task';
    section.append(
      el('div', {
        class: 'card oc-skip-card',
        role: 'status',
        'data-oc-setup-skipped': 'true',
        'data-oc-skip-reason': data.reason || 'instance-ready',
      },
        el('div', { class: 'oc-row-head' },
          el('strong', {}, isDelegated ? 'Instance setup skipped' : 'Instance is ready'),
          statusChip(el, 'healthy', isDelegated ? 'Scoped task' : 'Ready')),
        el('p', { class: 'sub flush' }, data.message || 'Setup is skipped.'),
        el('div', { class: 'oc-actions' },
          el('a', { class: 'btn primary', href: '#/home' }, 'Go to Home'),
          !isDelegated ? el('a', { class: 'btn', href: '#/health' }, 'Check service health') : null,
          !isDelegated ? el('a', { class: 'btn', href: '#/recovery' }, 'Recovery view') : null)),
    );
    if (typeof onSkipAdvanced === 'function') onSkipAdvanced(data);
    return { skipped: true, data, element: section };
  }

  const appSteps = Array.isArray(data?.appSteps) ? data.appSteps : [];
  const hostSteps = Array.isArray(data?.hostAdminSteps) ? data.hostAdminSteps : [];
  const optionalProviders = Array.isArray(data?.optionalProviders) ? data.optionalProviders : [];

  const testOutputResult = el('div', { class: 'oc-test-result', role: 'status', 'aria-live': 'polite' });
  if (data?.lastTestOutput) {
    testOutputResult.append(
      el('p', { class: 'sub flush' },
        `Last verified disposable output: ${data.lastTestOutput.toolId} (${String(data.lastTestOutput.format || 'svg').toUpperCase()}, ${data.lastTestOutput.bytes} bytes, no external publication) at ${fmtTime(data.lastTestOutput.checkedAt)}.`),
    );
  }

  const confirmBox = el('input', { type: 'checkbox', 'data-oc-confirm-test-output': 'true' });
  const runTestBtn = el('button', {
    type: 'button',
    class: 'btn primary',
    disabled: '',
    onclick: async () => {
      if (!confirmBox.checked) return;
      runTestBtn.disabled = true;
      testOutputResult.replaceChildren(el('p', { class: 'sub flush' }, 'Running disposable test output…'));
      try {
        const res = await api('/api/v1/system/readiness/test-output', {
          method: 'POST',
          body: { confirmWrite: true, intent: 'synthetic-test-output' },
        });
        testOutputResult.replaceChildren(
          el('p', { class: 'flush', 'data-oc-test-output-ok': 'true' },
            statusChip(el, 'healthy', 'Verified'),
            ' ',
            res.message || `Disposable output verified (${res.bytes} bytes).`),
        );
        toast('Disposable test output verified');
      } catch (err) {
        testOutputResult.replaceChildren(
          el('p', { class: 'form-err flush', role: 'alert' }, err?.message || 'Test output failed.'),
        );
      } finally {
        runTestBtn.disabled = !confirmBox.checked;
      }
    },
  }, 'Run disposable test output');

  confirmBox.addEventListener('change', () => {
    runTestBtn.disabled = !confirmBox.checked;
  });

  const stepList = (items, testAttr) => el('ol', { class: 'oc-step-list', [testAttr]: 'true' },
    ...items.map((step) => el('li', { class: 'oc-step-item', 'data-step-id': step.id, 'data-step-owner': step.owner },
      el('div', { class: 'oc-row-head' },
        el('strong', {}, step.title),
        statusChip(el, step.status === 'done' ? 'healthy' : step.status === 'attention' ? 'failed' : step.status === 'optional' ? 'disabled' : 'degraded',
          step.status === 'done' ? 'Done' : step.status === 'optional' ? 'Optional' : step.status === 'ready' ? 'Ready' : step.status === 'attention' ? 'Needs attention' : 'Next')),
      el('p', { class: 'sub flush' }, step.detail),
      step.href ? el('p', { class: 'flush' }, el('a', { class: 'btn btn-sm', href: step.href }, 'Open')) : null,
      step.id === 'test-output' ? el('div', { class: 'oc-intent-box stack' },
        el('label', { class: 'chk' }, confirmBox, el('span', {}, 'Confirm disposable test output (zero external publication)')),
        el('div', { class: 'oc-actions' }, runTestBtn),
        testOutputResult) : null)));

  section.append(
    el('div', { class: 'card stack', 'data-oc-setup-path': 'short' },
      el('div', { class: 'oc-row-head' },
        el('h2', { class: 'flush' }, 'Quick setup path'),
        statusChip(el, 'degraded', 'Setup needed')),
      el('p', { class: 'sub flush' }, data.message || 'Complete the short app steps below.'),
      el('h3', { class: 'detail-h' }, 'App administrator steps'),
      stepList(appSteps, 'data-oc-app-steps')),
    el('div', { class: 'card stack', 'data-oc-host-steps-card': 'true' },
      el('h3', { class: 'detail-h' }, 'Needs a host administrator'),
      el('p', { class: 'sub flush' }, 'Infrastructure and environment settings are managed by your host administrator, not inside the app.'),
      stepList(hostSteps, 'data-oc-host-steps')),
    optionalProviders.length
      ? el('details', { class: 'card oc-optional-providers' },
          el('summary', {}, el('span', { class: 'section-h' }, 'Optional advanced providers'), el('span', { class: 'muted' }, `${optionalProviders.length} optional`)),
          el('ul', { class: 'oc-list' }, ...optionalProviders.map((prov) => el('li', { class: 'oc-list-item' },
            el('div', { class: 'oc-row-head' },
              el('strong', {}, prov.title),
              statusChip(el, prov.configured ? 'healthy' : 'disabled', prov.configured ? 'Configured' : 'Optional')),
            el('p', { class: 'sub flush' }, prov.note),
            prov.href ? el('a', { class: 'btn btn-sm', href: prov.href }, 'Configure') : null))))
      : null,
  );

  return { skipped: false, data, element: section };
}

/**
 * Render the Plan 90 useful health view answering the four plain questions.
 * - Narrow alert strip ONLY for affected work (failed / degraded / stale / unknown).
 * - Healthy items keep details collapsed; affected items expand with scope, impact,
 *   freshness, source and permitted next action.
 * - Explicitly separates unknown/stale telemetry and disabled queues from failed services.
 */
export async function renderHealthChecksView(main, _params, deps = {}) {
  const { el, api, toast = () => {}, navigator: nav = typeof navigator !== 'undefined' ? navigator : null } = deps;
  const host = el('div', { class: 'oc-health-view stack' });
  main.append(host);

  async function load() {
    host.replaceChildren(
      el('div', { class: 'page-heading' }, el('h1', {}, 'Service health')),
      el('p', { class: 'sub', role: 'status' }, 'Checking service health…'),
    );
    let data;
    try {
      data = await api('/api/v1/system/health-checks');
    } catch (err) {
      const info = classifyLoadError(err, nav);
      host.replaceChildren(
        el('div', { class: 'page-heading' }, el('h1', {}, 'Service health')),
        el('section', { class: 'card oc-alert-card oc-tone--warning', role: 'alert', 'data-oc-health-error': info.status },
          el('h2', { class: 'flush' }, info.status === 'offline' ? 'Offline: live health unavailable' : 'Health checks unavailable'),
          el('p', { class: 'sub flush' }, info.message),
          el('p', { class: 'sub flush' }, 'Do not treat unavailable or offline telemetry as a healthy service.'),
          el('div', { class: 'oc-actions' },
            el('button', { type: 'button', class: 'btn primary', onclick: () => void load() }, 'Retry health check'))),
      );
      return;
    }

    const questions = Array.isArray(data?.questions) ? data.questions : [];
    const checks = Array.isArray(data?.checks) ? data.checks : [];
    const alerts = Array.isArray(data?.alerts) ? data.alerts : [];
    const extraChecks = checks.filter((c) => !questions.some((q) => q.id === c.id));

    const summaryText = questions.map((q) => `${q.question}: ${STATUS_LABELS[q.status] ?? q.status} (${q.impact})`).join('\n');
    const copyBtn = el('button', { type: 'button', class: 'btn btn-sm' }, 'Copy health summary');
    wireCopyFeedback(copyBtn, () => summaryText, {
      idleLabel: 'Copy health summary',
      copiedLabel: 'Copied \u2713',
      message: 'Health summary copied',
      toast,
    });

    const header = el('div', { class: 'page-heading' },
      el('div', {},
        el('h1', { class: 'flush' }, 'Service health'),
        el('p', { class: 'muted flush' }, `Checked ${fmtTime(data.checkedAt)} · ${data.summary?.healthyCount ?? 0} of ${questions.length} answers healthy`)),
      el('div', { class: 'oc-actions' },
        el('button', { type: 'button', class: 'btn btn-sm', onclick: () => void load() }, 'Refresh'),
        copyBtn,
        el('a', { class: 'btn btn-sm', href: '#/recovery' }, 'Recovery')));

    const alertStrip = alerts.length > 0
      ? el('section', { class: 'card oc-alert-strip', role: 'alert', 'aria-label': 'Affected work', 'data-oc-narrow-alert': 'true' },
          el('h2', { class: 'flush' }, `Affected work (${alerts.length})`),
          el('ul', { class: 'oc-alert-list' }, ...alerts.map((alert) => el('li', { class: 'oc-alert-item', 'data-alert-id': alert.id, 'data-oc-status': alert.status },
            el('div', { class: 'oc-row-head' },
              el('strong', {}, alert.label),
              statusChip(el, alert.status)),
            el('p', { class: 'flush' }, alert.impact),
            alert.affectedWork?.length
              ? el('p', { class: 'sub flush' }, `Affected: ${alert.affectedWork.join(', ')}`)
              : null,
            el('p', { class: 'sub flush' }, `Next action: ${alert.nextAction}`,
              alert.permittedRemediation?.href ? [' · ', el('a', { href: alert.permittedRemediation.href }, 'Open')] : null)))))
      : null;

    const renderCheckDetails = (item) => el('div', { class: 'oc-check-meta stack' },
      el('p', { class: 'flush' }, item.impact),
      el('dl', { class: 'oc-dl' },
        el('dt', {}, 'Last checked'), el('dd', {}, `${fmtTime(item.checkedAt)} (${item.freshness})`),
        el('dt', {}, 'Source'), el('dd', {}, item.source),
        el('dt', {}, 'Scope'), el('dd', {}, item.scope),
        item.affectedWork?.length ? [el('dt', {}, 'Affected work'), el('dd', {}, item.affectedWork.join(', '))] : null,
        el('dt', {}, 'Next action'), el('dd', {}, item.nextAction)),
      item.permittedRemediation?.href
        ? el('p', { class: 'flush' }, el('a', { class: 'btn btn-sm', href: item.permittedRemediation.href }, 'Open remediation'))
        : (item.permittedRemediation?.hostAdminRequired
            ? el('p', { class: 'muted flush' }, 'Requires a host administrator.')
            : null));

    const questionCards = questions.map((q) => {
      const needsAttention = q.status === 'failed' || q.status === 'degraded' || q.status === 'stale' || q.status === 'unknown';
      return el('details', {
        class: `card oc-question-card oc-border--${STATUS_TONES[q.status] ?? 'muted'}`,
        'data-oc-question': q.id,
        'data-oc-status': q.status,
        ...(needsAttention ? { open: '' } : {}),
      },
        el('summary', { class: 'oc-question-summary' },
          el('span', { class: 'oc-question-title' }, q.question),
          statusChip(el, q.status)),
        renderCheckDetails(q));
    });

    const componentDetails = extraChecks.length
      ? el('details', { class: 'card oc-components', 'data-oc-components': 'true' },
          el('summary', {},
            el('span', { class: 'section-h' }, 'Component and queue status'),
            el('span', { class: 'muted' }, `${extraChecks.length} checks`)),
          el('div', { class: 'stack' }, ...extraChecks.map((item) => el('div', { class: 'oc-component-row', 'data-oc-check': item.id, 'data-oc-status': item.status },
            el('div', { class: 'oc-row-head' },
              el('strong', {}, item.label),
              statusChip(el, item.status)),
            el('p', { class: 'sub flush' }, item.impact),
            el('p', { class: 'muted flush' }, `Source: ${item.source} · Checked: ${fmtTime(item.checkedAt)} (${item.freshness})`)))))
      : null;

    host.replaceChildren(
      header,
      ...(alertStrip ? [alertStrip] : []),
      el('div', { class: 'oc-questions stack', 'data-oc-questions': 'true' }, ...questionCards),
      ...(componentDetails ? [componentDetails] : []),
    );
  }

  await load();
  return { refresh: load, element: host };
}

/**
 * Render a reusable Policy Impact Preview & Safe Apply panel.
 * Previews who gains/loses access on a safe sample, flags last-admin and
 * self-lockout risks, sends If-Match concurrency version, and documents rollback.
 */
export function renderPolicyImpactPanel(host, deps = {}) {
  const { el, api, toast = () => {}, getProposal, onApplied, onRefresh, form } = deps;
  const panel = el('section', { class: 'card stack oc-policy-impact', 'aria-label': 'Policy impact preview' });
  const previewHost = el('div', { class: 'stack', role: 'status', 'aria-live': 'polite' });
  const rollbackHost = el('div', { class: 'stack' });
  const errorEl = el('p', { class: 'form-err flush', role: 'alert', hidden: '' });

  let currentPreview = null;
  let previewedProposal = null;
  let previewedProposalJson = null;
  let lastApplied = null;

  const confirmBox = el('input', { type: 'checkbox', 'data-oc-confirm-policy': 'true' });
  const previewBtn = el('button', { type: 'button', class: 'btn', onclick: () => void runPreview() }, 'Preview access impact');
  const applyBtn = el('button', { type: 'button', class: 'btn primary', disabled: '', onclick: () => void runApply() }, 'Save policy change');

  const syncApplyButton = () => {
    applyBtn.disabled = !currentPreview || !previewedProposal || Boolean(currentPreview.blocked) || !confirmBox.checked;
  };
  const invalidate = () => {
    if (!currentPreview && !previewedProposal) return;
    currentPreview = null;
    previewedProposal = null;
    previewedProposalJson = null;
    confirmBox.checked = false;
    previewHost.replaceChildren(
      el('p', { class: 'sub flush', 'data-oc-preview-stale': 'true' }, 'Policy inputs changed since your last preview. Run Preview access impact again before saving.'),
    );
    syncApplyButton();
  };
  if (form && typeof form.addEventListener === 'function') {
    form.addEventListener('input', invalidate);
    form.addEventListener('change', invalidate);
  }
  confirmBox.addEventListener('change', syncApplyButton);

  async function runPreview() {
    errorEl.hidden = true;
    errorEl.textContent = '';
    const proposal = typeof getProposal === 'function' ? getProposal() : null;
    if (!proposal) {
      errorEl.hidden = false;
      errorEl.textContent = 'Enter a policy change before previewing impact.';
      return;
    }
    const frozen = JSON.parse(JSON.stringify(proposal));
    const frozenJson = JSON.stringify(frozen);
    previewBtn.disabled = true;
    previewHost.replaceChildren(el('p', { class: 'sub flush' }, 'Calculating access impact on safe sample…'));
    try {
      const preview = await api('/api/v1/system/policy-impact/preview', { method: 'POST', body: frozen });
      currentPreview = preview;
      previewedProposal = frozen;
      previewedProposalJson = frozenJson;
      const gained = Array.isArray(preview.gained) ? preview.gained : [];
      const lost = Array.isArray(preview.lost) ? preview.lost : [];
      const riskReasons = Array.isArray(preview.riskReasons) ? preview.riskReasons : [];

      previewHost.replaceChildren(
        el('div', { class: 'oc-row-head' },
          el('strong', {}, `Preview against ${preview.sampleSize} sample accounts`),
          el('span', { class: 'muted mono' }, `Version ${preview.baseVersion}`)),
        riskReasons.length > 0
          ? el('div', { class: 'oc-alert-card oc-tone--critical', role: 'alert', 'data-oc-lockout-risk': 'true' },
              el('strong', {}, 'Save blocked: administrative lockout risk'),
              el('ul', { class: 'oc-list' }, ...riskReasons.map((reason) => el('li', {}, reason))))
          : null,
        el('div', { class: 'oc-impact-grid' },
          el('div', { class: 'oc-impact-col', 'data-oc-gained': String(gained.length) },
            el('strong', {}, `Gains access (${gained.length})`),
            gained.length
              ? el('ul', { class: 'oc-list' }, ...gained.map((e) => el('li', {}, `${e.subject} · ${e.action} (${e.resource})`)))
              : el('p', { class: 'muted flush' }, 'No sample accounts gain access.')),
          el('div', { class: 'oc-impact-col', 'data-oc-lost': String(lost.length) },
            el('strong', {}, `Loses access (${lost.length})`),
            lost.length
              ? el('ul', { class: 'oc-list' }, ...lost.map((e) => el('li', {}, `${e.subject} · ${e.action} (${e.resource})`)))
              : el('p', { class: 'muted flush' }, 'No sample accounts lose access.'))),
        preview.rollback
          ? el('div', { class: 'oc-rollback-box', 'data-oc-rollback': 'true' },
              el('strong', {}, 'Documented rollback path'),
              el('p', { class: 'sub flush' }, preview.rollback.summary),
              el('p', { class: 'muted flush' }, preview.rollback.doesNotUndo))
          : null,
      );
    } catch (err) {
      currentPreview = null;
      previewedProposal = null;
      previewedProposalJson = null;
      previewHost.replaceChildren();
      errorEl.hidden = false;
      errorEl.textContent = err?.message || 'Could not preview policy impact.';
    } finally {
      previewBtn.disabled = false;
      syncApplyButton();
    }
  }

  async function runApply() {
    if (!currentPreview || !previewedProposal || currentPreview.blocked || !confirmBox.checked) return;
    errorEl.hidden = true;
    errorEl.textContent = '';
    const liveProposal = typeof getProposal === 'function' ? getProposal() : null;
    if (!liveProposal || JSON.stringify(liveProposal) !== previewedProposalJson) {
      invalidate();
      errorEl.hidden = false;
      errorEl.textContent = 'Policy inputs changed since your preview. Run Preview access impact again before saving.';
      return;
    }
    const proposalToSend = previewedProposal;
    applyBtn.disabled = true;
    try {
      const applied = await api('/api/v1/system/policy-impact/apply', {
        method: 'POST',
        headers: { 'if-match': `"${currentPreview.baseVersion}"` },
        body: { ...proposalToSend, expectedVersion: currentPreview.baseVersion, confirmWrite: true },
      });
      lastApplied = applied;
      currentPreview = null;
      previewedProposal = null;
      previewedProposalJson = null;
      confirmBox.checked = false;
      toast('Policy change saved');
      if (applied.rollback?.noop) {
        rollbackHost.replaceChildren(
          el('div', { class: 'oc-rollback-box', 'data-oc-applied': 'true', 'data-oc-noop': 'true' },
            el('p', { class: 'flush' }, `No changes were required (version ${applied.version}).`),
            el('p', { class: 'sub flush' }, applied.rollback.summary)),
        );
      } else if (applied.rollback?.restorePayload) {
        const rbBtn = el('button', {
          type: 'button',
          class: 'btn btn-sm',
          onclick: async () => {
            rbBtn.disabled = true;
            try {
              await api('/api/v1/system/policy-impact/apply', {
                method: 'POST',
                headers: { 'if-match': `"${applied.version}"` },
                body: { ...applied.rollback.restorePayload, expectedVersion: applied.version, confirmWrite: true },
              });
              toast('Rollback applied');
              rollbackHost.replaceChildren(el('p', { class: 'sub flush', 'data-oc-rollback-done': 'true' }, 'Previous policy state restored.'));
              onApplied?.({ rolledBack: true });
            } catch (err) {
              errorEl.hidden = false;
              errorEl.textContent = err?.message || 'Rollback failed.';
              rbBtn.disabled = false;
            }
          },
        }, 'Roll back this change');
        const refreshBtn = typeof onRefresh === 'function'
          ? el('button', { type: 'button', class: 'btn btn-sm', onclick: () => onRefresh() }, 'Refresh list')
          : null;
        rollbackHost.replaceChildren(
          el('div', { class: 'oc-rollback-box', 'data-oc-applied': 'true' },
            el('p', { class: 'flush' }, `Saved policy version ${applied.version}.`),
            el('p', { class: 'sub flush' }, applied.rollback.summary),
            el('div', { class: 'oc-actions' }, rbBtn, refreshBtn)),
        );
      }
      onApplied?.(applied);
    } catch (err) {
      errorEl.hidden = false;
      errorEl.textContent = err?.code === 'POLICY_CONFLICT'
        ? 'Policy changed since your preview. Refresh the preview before saving.'
        : (err?.message || 'Could not save policy change.');
    } finally {
      syncApplyButton();
    }
  }

  panel.append(
    el('h2', { class: 'flush' }, 'Preview impact before saving'),
    el('p', { class: 'sub flush' }, 'Inspect who gains or loses access on a safe sample, check for lockout risk, and confirm before saving.'),
    el('div', { class: 'oc-actions' }, previewBtn),
    previewHost,
    el('label', { class: 'chk' }, confirmBox, el('span', {}, 'I have reviewed the impact preview and want to save this policy change')),
    el('div', { class: 'oc-actions' }, applyBtn),
    errorEl,
    rollbackHost,
  );
  host.append(panel);
  return { preview: runPreview, apply: runApply, invalidate, getLastApplied: () => lastApplied, element: panel };
}

/**
 * Render the Plan 90 Recovery view (or support-only Redacted Diagnostics view).
 * Strictly distinguishes backup age from last verified restore, reports missing
 * dependencies and storage/export portability limits, offers isolated restore
 * rehearsal for owners, and renders a redacted diagnostic bundle preview.
 */
export async function renderRecoveryView(main, _params, deps = {}) {
  const {
    el,
    api,
    toast = () => {},
    supportOnly = false,
    navigator: nav = typeof navigator !== 'undefined' ? navigator : null,
  } = deps;
  const host = el('div', { class: 'oc-recovery-view stack' });
  main.append(host);

  async function renderDiagnosticsSection(bundleData) {
    const jsonText = JSON.stringify(bundleData, null, 2);
    const copyBtn = el('button', { type: 'button', class: 'btn btn-sm' }, 'Copy redacted bundle');
    wireCopyFeedback(copyBtn, () => jsonText, {
      idleLabel: 'Copy redacted bundle',
      copiedLabel: 'Copied \u2713',
      message: 'Redacted diagnostic bundle copied',
      toast,
    });
    return el('section', { class: 'card stack', 'data-oc-diagnostics': 'true', 'data-oc-audience': bundleData.audience || 'support-redacted' },
      el('div', { class: 'oc-row-head' },
        el('h2', { class: 'flush' }, 'Redacted diagnostic bundle'),
        statusChip(el, 'healthy', 'Redacted · Safe to share')),
      el('p', { class: 'sub flush' }, bundleData.redactionPolicy || 'Secrets, tokens, credentials and emails are stripped.'),
      el('div', { class: 'oc-actions' }, copyBtn),
      el('pre', { class: 'mono oc-diag-pre', tabindex: '0' }, jsonText));
  }

  async function load() {
    host.replaceChildren(
      el('div', { class: 'page-heading' }, el('h1', {}, supportOnly ? 'Diagnostic bundle' : 'Recovery and diagnostics')),
      el('p', { class: 'sub', role: 'status' }, 'Loading recovery status…'),
    );

    if (supportOnly) {
      try {
        const bundle = await api('/api/v1/system/recovery/diagnostics');
        host.replaceChildren(
          el('div', { class: 'page-heading' },
            el('h1', { class: 'flush' }, 'Redacted diagnostics'),
            el('button', { type: 'button', class: 'btn btn-sm', onclick: () => void load() }, 'Refresh')),
          el('p', { class: 'sub flush' }, 'Read-only support view. No secrets, credentials or administrative actions are exposed.'),
          await renderDiagnosticsSection(bundle),
        );
      } catch (err) {
        const info = classifyLoadError(err, nav);
        host.replaceChildren(
          el('h1', {}, 'Redacted diagnostics'),
          el('p', { class: 'form-err', role: 'alert' }, info.message),
        );
      }
      return;
    }

    let recovery;
    let bundle = null;
    try {
      [recovery, bundle] = await Promise.all([
        api('/api/v1/system/recovery'),
        api('/api/v1/system/recovery/diagnostics').catch(() => null),
      ]);
    } catch (err) {
      const info = classifyLoadError(err, nav);
      host.replaceChildren(
        el('div', { class: 'page-heading' }, el('h1', {}, 'Recovery and diagnostics')),
        el('section', { class: 'card oc-alert-card oc-tone--warning', role: 'alert' },
          el('strong', {}, info.status === 'offline' ? 'Offline: recovery status unavailable' : 'Recovery status unavailable'),
          el('p', { class: 'sub flush' }, info.message)),
      );
      return;
    }

    const rehearsalResult = el('div', { class: 'stack', role: 'status', 'aria-live': 'polite' });
    const confirmRehearse = el('input', { type: 'checkbox', 'data-oc-confirm-rehearse': 'true' });
    const rehearseBtn = el('button', {
      type: 'button',
      class: 'btn primary',
      disabled: '',
      onclick: async () => {
        if (!confirmRehearse.checked) return;
        rehearseBtn.disabled = true;
        rehearsalResult.replaceChildren(el('p', { class: 'sub flush' }, 'Rehearsing disposable snapshot restore in an isolated instance…'));
        try {
          const res = await api('/api/v1/system/recovery/rehearse', {
            method: 'POST',
            body: { confirmWrite: true, intent: 'restore-rehearsal' },
          });
          rehearsalResult.replaceChildren(
            el('p', { class: 'flush', 'data-oc-rehearsal-ok': 'true' },
              statusChip(el, res.ok ? 'healthy' : 'failed', res.ok ? 'Rehearsal passed' : 'Rehearsal failed'),
              ' ',
              res.note || `Fixture ${res.toolId} restored and rendered (${res.bytes} bytes).`),
          );
          toast('Isolated restore rehearsal completed');
        } catch (err) {
          rehearsalResult.replaceChildren(el('p', { class: 'form-err flush', role: 'alert' }, err?.message || 'Restore rehearsal failed.'));
        } finally {
          rehearseBtn.disabled = !confirmRehearse.checked;
        }
      },
    }, 'Rehearse disposable restore');
    confirmRehearse.addEventListener('change', () => {
      rehearseBtn.disabled = !confirmRehearse.checked;
    });

    const backupCard = el('section', { class: 'card stack', 'data-oc-backup': recovery.backup.status },
      el('div', { class: 'oc-row-head' },
        el('h2', { class: 'flush' }, 'Backup age'),
        statusChip(el, recovery.backup.status === 'fresh' ? 'healthy' : recovery.backup.status === 'missing' ? 'failed' : 'stale',
          recovery.backup.status === 'fresh' ? 'Recent backup' : recovery.backup.status === 'missing' ? 'Missing backup' : 'Stale backup')),
      el('p', { class: 'flush' }, recovery.backup.lastBackupAt
        ? `Last backup: ${fmtTime(recovery.backup.lastBackupAt)} (${recovery.backup.ageHours}h ago, source: ${recovery.backup.source}).`
        : 'No backup timestamp is recorded.'),
      el('p', { class: 'sub flush', 'data-oc-recoverability-note': 'true' }, recovery.backup.note));

    const restoreCard = el('section', { class: 'card stack', 'data-oc-restore': recovery.restore.status },
      el('div', { class: 'oc-row-head' },
        el('h2', { class: 'flush' }, 'Last verified restore'),
        statusChip(el, recovery.restore.status === 'verified' ? 'healthy' : recovery.restore.status === 'failed' ? 'failed' : 'degraded',
          recovery.restore.status === 'verified' ? 'Verified' : recovery.restore.status === 'unverified' ? 'Unverified' : recovery.restore.status)),
      el('p', { class: 'flush' }, recovery.restore.message),
      recovery.restore.lastVerifiedRestoreAt
        ? el('p', { class: 'muted flush' }, `Verified at ${fmtTime(recovery.restore.lastVerifiedRestoreAt)} (${recovery.restore.target ?? 'isolated instance'}).`)
        : null,
      recovery.restore.canRehearse
        ? el('div', { class: 'oc-intent-box stack' },
            el('label', { class: 'chk' }, confirmRehearse, el('span', {}, 'Confirm isolated restore rehearsal on a disposable fixture (live data untouched)')),
            el('div', { class: 'oc-actions' }, rehearseBtn),
            rehearsalResult)
        : null);

    const depsList = Array.isArray(recovery.missingDependencies) ? recovery.missingDependencies : [];
    const depsCard = el('section', { class: 'card stack', 'data-oc-missing-deps': String(depsList.length) },
      el('h2', { class: 'flush' }, 'Missing dependencies'),
      depsList.length
        ? el('ul', { class: 'oc-list' }, ...depsList.map((dep) => el('li', { class: 'oc-list-item', 'data-dep-id': dep.id },
            el('div', { class: 'oc-row-head' },
              el('strong', {}, dep.label),
              statusChip(el, dep.severity === 'required' ? 'failed' : 'degraded', dep.severity === 'required' ? 'Required' : 'Optional')),
            el('p', { class: 'sub flush' }, `${dep.impact} ${dep.nextAction}`))))
        : el('p', { class: 'sub flush' }, 'No missing recovery dependencies reported.'));

    const storageCard = el('section', { class: 'card stack', 'data-oc-storage': recovery.storage.supportedForRecovery ? 'supported' : 'limited' },
      el('div', { class: 'oc-row-head' },
        el('h2', { class: 'flush' }, 'Storage and export portability'),
        statusChip(el, recovery.storage.supportedForRecovery ? 'healthy' : 'degraded',
          recovery.storage.supportedForRecovery ? 'Supported' : 'Portability limits')),
      el('p', { class: 'flush' }, `Database store: ${recovery.storage.storeKind} · Blob storage: ${recovery.storage.blobDriver} · Durable: ${recovery.storage.durable ? 'yes' : 'no'}.`),
      recovery.storage.limits?.length
        ? el('ul', { class: 'oc-list' }, ...recovery.storage.limits.map((lim) => el('li', {}, lim)))
        : el('p', { class: 'sub flush' }, 'No storage portability limits reported.'));

    host.replaceChildren(
      el('div', { class: 'page-heading' },
        el('h1', { class: 'flush' }, 'Recovery and diagnostics'),
        el('div', { class: 'oc-actions' },
          el('button', { type: 'button', class: 'btn btn-sm', onclick: () => void load() }, 'Refresh'),
          el('a', { class: 'btn btn-sm', href: '#/health' }, 'Service health'))),
      el('div', { class: 'grid two' }, backupCard, restoreCard),
      depsCard,
      storageCard,
      ...(bundle ? [await renderDiagnosticsSection(bundle)] : []),
    );
  }

  await load();
  return { refresh: load, element: host };
}

/**
 * Minimal Plan 90 registration onto the console's shared view and action registry.
 * Preserves Plan 84 permission filtering strictly.
 */
export function registerOperatorConfidence({ registry, registerView, viewDeps }) {
  if (typeof registerView === 'function') {
    registerView('health', {
      title: 'Service health',
      render: (main, params) => renderHealthChecksView(main, params, viewDeps()),
    });
    registerView('recovery', {
      title: 'Recovery',
      render: (main, params) => renderRecoveryView(main, params, viewDeps()),
    });
    registerView('diagnostics', {
      title: 'Redacted diagnostics',
      render: (main, params) => renderRecoveryView(main, params, { ...viewDeps(), supportOnly: true }),
    });
  }
  if (registry && typeof registry.register === 'function') {
    registry.register({
      id: 'check-recovery',
      title: 'Check backups and recovery',
      summary: 'Inspect backup age, verified restore status, storage limits and redacted diagnostics.',
      category: 'operator',
      icon: 'setup',
      aliases: ['check recovery', 'backup status', 'verified restore', 'diagnostic bundle', 'storage portability'],
      keywords: 'backup restore recovery rehearsal diagnostics storage portability',
      requiresAnyView: ['recovery'],
      requiresAnyAction: ['instance.config', 'telemetry.view', 'fleet.view'],
      destination: '#/recovery',
      returnPath: '#/home',
      pinnable: true,
      readOnlyOnOpen: true,
    });
  }
}
