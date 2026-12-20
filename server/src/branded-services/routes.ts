// SPDX-License-Identifier: MPL-2.0
/**
 * HTTP routes for Plan 91 isolated branded services.
 *
 * Strictly opt-in (`config.brandedServices.enabled`): when disabled, ZERO
 * routes are registered so default SUSE deployments have zero behaviour or
 * route-table difference.
 */
import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { createRouter } from '../api/router.ts';
import { readJson, sendError, sendJson } from '../api/router.ts';
import { INERT_BYTE_HEADERS, matchesEtag } from '../api/file-delivery.ts';
import { clientIp } from '../observability/rate-limit.ts';
import { BrandedServiceError, BrandedServicesStore } from './store.ts';
import {
  brandedServicesConfig,
  type BrandedServicesConfig,
  type OrganisationPackSource,
  type PublicBrandSubset,
} from './types.ts';

type Router = ReturnType<typeof createRouter>;

export interface BrandedServicesRouteDeps {
  config: {
    brandedServices?: Partial<BrandedServicesConfig>;
    rateLimit?: { trustedProxyHops?: number };
    instance?: { pack?: string };
  };
  now?: () => Date;
  stateDir?: string | null;
  initialPacks?: OrganisationPackSource[];
  /** Existing Work console member check (optional; recipient-admin tokens work without Work credentials). */
  currentWorkAdmin?: (req: IncomingMessage) => Promise<{
    id: string;
    role: string;
    canEditBrand?: boolean;
    canConfigure?: boolean;
  } | null>;
  audit?: (actor: string, action: string, target: string, detail?: Record<string, unknown>) => Promise<unknown>;
}

function escapeHtml(value: string): string {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function safeJsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026');
}

function renderPublicServiceHtml(
  bundle: PublicBrandSubset,
  requestedLang: string | undefined,
  nonce: string,
): { html: string; resolvedLocale: string } {
  const chosenTranslation =
    bundle.translations.find((t) => t.locale === requestedLang) ??
    bundle.translations.find((t) => t.locale === bundle.locale) ??
    bundle.translations[0];
  const resolvedLocale = chosenTranslation?.locale ?? bundle.locale;
  const dir = chosenTranslation?.direction ?? 'ltr';
  const heading = chosenTranslation?.heading ?? bundle.firstUsePolicy.task;
  const taskSummary = chosenTranslation?.taskSummary ?? bundle.tagline;
  const exitLabel = chosenTranslation?.sharedDeviceExitLabel ?? 'Clear shared device session';
  const staffLabel = chosenTranslation?.staffEntranceLabel ?? 'Staff entrance';

  const localTasks = bundle.exampleTasks.filter((t) => t.mode === 'local-anonymous');
  const submissionTasks = bundle.exampleTasks.filter((t) => t.mode === 'scoped-submission');
  const firstSubTask = submissionTasks[0] ?? null;

  const tasksHtml = bundle.exampleTasks
    .map(
      (task) => `<article class="bs-card" data-task-mode="${escapeHtml(task.mode)}">
  <h3>${escapeHtml(task.title)}</h3>
  <p>${escapeHtml(task.summary)}</p>
  <p><strong>Mode:</strong> ${task.mode === 'local-anonymous' ? 'Local anonymous authoring (zero server upload, works offline after load)' : 'Opt-in scoped submission (staff review required before public release)'}</p>
  <p><strong>Accessible alternative:</strong> ${escapeHtml(task.accessibleAlternative)}</p>
  <details>
    <summary>Printable instructions</summary>
    <ol>${task.printableInstructions.map((step) => `<li>${escapeHtml(step)}</li>`).join('')}</ol>
  </details>
</article>`,
    )
    .join('\n');

  const localAuthoringHtml = localTasks.length
    ? `<section class="bs-card" aria-label="Local anonymous flyer studio" id="bs-local-studio">
      <h3>${escapeHtml(chosenTranslation?.localAuthoringLabel ?? 'Make locally (nothing uploaded)')}</h3>
      <p>Everything here stays in your browser. Nothing is sent to any server.</p>
      <form id="bs-flyer-form" class="bs-grid">
        <label>Event title <input type="text" id="bs-flyer-title" value="Community Workshop" maxlength="100"></label>
        <label>Date and time <input type="text" id="bs-flyer-date" value="Saturday 14:00" maxlength="80"></label>
        <label>Venue <input type="text" id="bs-flyer-venue" value="Neighbourhood Hall" maxlength="100"></label>
        <label>Accessible details <textarea id="bs-flyer-details" rows="2" maxlength="240">Free entry. Step-free access.</textarea></label>
      </form>
      <div class="bs-preview" id="bs-flyer-preview" aria-label="Live local flyer preview"></div>
      <div class="bs-actions no-print">
        <button type="button" class="bs-btn" id="bs-download-svg">Download SVG privately</button>
        <button type="button" class="bs-btn bs-btn-secondary" id="bs-print-flyer">Print flyer</button>
      </div>
      <p id="bs-local-status" role="status" aria-live="polite"></p>
    </section>`
    : '';

  const submissionSectionHtml = firstSubTask
    ? `<section class="bs-card no-print" aria-label="Opt-in community submission" id="bs-submission-section">
      <h3>${escapeHtml(chosenTranslation?.submissionLabel ?? firstSubTask.title)}</h3>
      ${
        bundle.intakeStatus.enabled
          ? `<p>Consent notice: only your title, alt text, format, and graphic bytes are sent to ${escapeHtml(bundle.organisationName)} for staff review (retained up to ${escapeHtml(String(bundle.intakeStatus.retentionDays))} days). Do not include personal contact details.</p>
      <form id="bs-submit-form" action="/api/v1/branded-services/${encodeURIComponent(bundle.orgSlug)}/submissions" method="post">
        <input type="hidden" name="taskId" value="${escapeHtml(firstSubTask.id)}">
        <div class="bs-grid">
          <label>Graphic title <input type="text" id="bs-sub-title" required maxlength="140"></label>
          <label>Accessible alt text <input type="text" id="bs-sub-alt" required minlength="5" maxlength="400"></label>
          <label>Format <select id="bs-sub-format">${bundle.intakeStatus.allowedFormats.map((f) => `<option value="${escapeHtml(f)}">${escapeHtml(f.toUpperCase())}</option>`).join('')}</select></label>
          <label>Graphic file <input type="file" id="bs-sub-file" required></label>
        </div>
        <button type="submit" class="bs-btn">Submit for staff review</button>
      </form>`
          : `<div class="bs-notice" role="status" data-intake-paused="true">
        <strong>Public intake is currently paused.</strong>
        <p>${escapeHtml(bundle.intakeStatus.pausedReason || 'New submissions are paused. Local anonymous authoring above remains fully available.')}</p>
      </div>`
      }
      <p id="bs-sub-result" role="status" aria-live="polite"></p>
      <hr>
      <h4>Check your submission status</h4>
      <p>Enter your private status token. Sent via header only (never placed in the URL).</p>
      <div class="bs-actions">
        <input type="password" id="bs-status-token" placeholder="bsstat_..." autocomplete="off" aria-label="Private submission status token">
        <button type="button" class="bs-btn bs-btn-secondary" id="bs-check-status">Check status</button>
      </div>
      <p id="bs-status-output" role="status" aria-live="polite"></p>
    </section>`
    : '';

  const langLinks = bundle.translations
    .map(
      (t) =>
        `<a href="?lang=${encodeURIComponent(t.locale)}"${t.locale === resolvedLocale ? ' aria-current="page"' : ''}>${escapeHtml(t.locale.toUpperCase())}</a>`,
    )
    .join(' ');

  const bootData = safeJsonForScript({
    orgSlug: bundle.orgSlug,
    organisationName: bundle.organisationName,
    primaryColor: bundle.theme.primaryColor,
    surfaceColor: bundle.theme.surfaceColor,
    textColor: bundle.theme.textColor,
    submitEndpoint: `/api/v1/branded-services/${encodeURIComponent(bundle.orgSlug)}/submissions`,
    statusEndpoint: `/api/v1/branded-services/${encodeURIComponent(bundle.orgSlug)}/submissions/status`,
  });

  const html = `<!doctype html>
<html lang="${escapeHtml(resolvedLocale)}" dir="${escapeHtml(dir)}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(bundle.organisationName)} - ${escapeHtml(heading)}</title>
  <style nonce="${escapeHtml(nonce)}">
    :root { --bs-primary: ${escapeHtml(bundle.theme.primaryColor)}; --bs-surface: ${escapeHtml(bundle.theme.surfaceColor)}; --bs-text: ${escapeHtml(bundle.theme.textColor)}; }
    body { font-family: system-ui, -apple-system, sans-serif; background: var(--bs-surface); color: var(--bs-text); margin: 0; padding: 1.25rem; line-height: 1.5; }
    main { max-width: 50rem; margin: 0 auto; }
    .bs-card { background: #fff; border: 1px solid #cbd5e1; border-radius: 0.5rem; padding: 1rem; margin: 1rem 0; }
    .bs-notice { border-left: 4px solid var(--bs-primary); padding: 0.75rem 1rem; background: #fff; margin: 1rem 0; }
    .bs-grid { display: grid; gap: 0.65rem; margin: 0.75rem 0; }
    .bs-grid label { display: grid; gap: 0.25rem; font-weight: 600; }
    .bs-grid input, .bs-grid textarea, .bs-grid select { font: inherit; padding: 0.45rem; border: 1px solid #94a3b8; border-radius: 0.25rem; }
    .bs-preview { margin: 0.75rem 0; border: 1px solid #cbd5e1; padding: 0.5rem; background: #fff; }
    .bs-actions { display: flex; flex-wrap: wrap; gap: 0.5rem; margin-top: 0.5rem; }
    .bs-btn { display: inline-block; padding: 0.6rem 1rem; border-radius: 0.375rem; border: 1px solid var(--bs-primary); background: var(--bs-primary); color: #fff; text-decoration: none; cursor: pointer; font: inherit; }
    .bs-btn-secondary { background: #fff; color: var(--bs-text); }
    .bs-footer { margin-top: 2rem; border-top: 1px solid #cbd5e1; padding-top: 1rem; display: flex; flex-wrap: wrap; gap: 1rem; justify-content: space-between; }
    @media print { .no-print { display: none; } }
  </style>
</head>
<body data-org-slug="${escapeHtml(bundle.orgSlug)}" data-cache-key="${escapeHtml(bundle.cacheKey)}">
  <main>
    <header>
      <p><small>${escapeHtml(bundle.commitmentNotice)}</small></p>
      <nav aria-label="Language" class="no-print">${langLinks}</nav>
      <h1>${escapeHtml(bundle.organisationName)}</h1>
      <h2>${escapeHtml(heading)}</h2>
      <p>${escapeHtml(taskSummary)}</p>
    </header>

    <section class="bs-notice" aria-label="First-use policy">
      <h3>Before you start</h3>
      <dl>
        <dt>Organisation</dt><dd>${escapeHtml(bundle.firstUsePolicy.organisationName)}</dd>
        <dt>Task</dt><dd>${escapeHtml(bundle.firstUsePolicy.task)}</dd>
        <dt>What stays local</dt><dd>${escapeHtml(bundle.firstUsePolicy.staysLocal)}</dd>
        <dt>What is sent</dt><dd>${escapeHtml(bundle.firstUsePolicy.sentToServer)}</dd>
        <dt>Who sees it</dt><dd>${escapeHtml(bundle.firstUsePolicy.whoSeesIt)}</dd>
        <dt>Retention</dt><dd>${escapeHtml(String(bundle.firstUsePolicy.retentionDays))} days for submitted items (0 server retention for local downloads)</dd>
        <dt>Where to get help</dt><dd>${escapeHtml(bundle.firstUsePolicy.whereToGetHelp)}</dd>
      </dl>
    </section>

    <section aria-label="Available tasks">
      ${tasksHtml}
    </section>

    ${localAuthoringHtml}
    ${submissionSectionHtml}

    <section class="bs-card no-print" aria-label="Shared device safety">
      <h3>Shared device exit</h3>
      <p>${escapeHtml(bundle.firstUsePolicy.sharedDeviceExit)} Note: files already saved to this device's Downloads folder or browser history must be removed manually.</p>
      <button type="button" class="bs-btn bs-btn-secondary" id="bs-shared-exit">${escapeHtml(exitLabel)}</button>
      <p id="bs-exit-status" role="status" aria-live="polite"></p>
    </section>

    <footer class="bs-footer">
      <span>Help: ${escapeHtml(bundle.contact.supportEmail)} (${escapeHtml(bundle.contact.responseExpectation)})</span>
      <span class="no-print">
        <a href="${escapeHtml(bundle.recipientAdminUrl)}" data-recipient-admin="true">Recipient admin</a> |
        <a href="${escapeHtml(bundle.staffEntranceUrl)}" data-staff-entrance="true">${escapeHtml(staffLabel)}</a>
      </span>
    </footer>
  </main>
  <script nonce="${escapeHtml(nonce)}">
    (function(){
      var cfg = ${bootData};
      var storagePrefix = 'lolly-service:' + cfg.orgSlug + ':';
      var activeObjectUrls = [];
      var sessionGen = 0;
      var activeAbort = null;

      function escXml(s) {
        return String(s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
      }

      function buildFlyerSvg() {
        var title = (document.getElementById('bs-flyer-title') || {}).value || '';
        var date = (document.getElementById('bs-flyer-date') || {}).value || '';
        var venue = (document.getElementById('bs-flyer-venue') || {}).value || '';
        var details = (document.getElementById('bs-flyer-details') || {}).value || '';
        return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 340" role="img" aria-label="' + escXml(title) + '">' +
          '<rect width="600" height="340" fill="' + escXml(cfg.surfaceColor) + '" stroke="' + escXml(cfg.primaryColor) + '" stroke-width="8"/>' +
          '<rect width="600" height="72" fill="' + escXml(cfg.primaryColor) + '"/>' +
          '<text x="24" y="45" fill="#ffffff" font-family="system-ui,sans-serif" font-size="22" font-weight="700">' + escXml(cfg.organisationName) + '</text>' +
          '<text x="24" y="130" fill="' + escXml(cfg.textColor) + '" font-family="system-ui,sans-serif" font-size="28" font-weight="700">' + escXml(title) + '</text>' +
          '<text x="24" y="176" fill="' + escXml(cfg.textColor) + '" font-family="system-ui,sans-serif" font-size="18">' + escXml(date) + ' | ' + escXml(venue) + '</text>' +
          '<text x="24" y="224" fill="' + escXml(cfg.textColor) + '" font-family="system-ui,sans-serif" font-size="16">' + escXml(details) + '</text>' +
          '</svg>';
      }

      function renderPreview() {
        var preview = document.getElementById('bs-flyer-preview');
        if (!preview) return;
        var svg = buildFlyerSvg();
        var img = document.createElement('img');
        img.alt = 'Local event flyer preview';
        img.style.maxWidth = '100%';
        img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
        preview.replaceChildren(img);
        try {
          sessionStorage.setItem(storagePrefix + 'draft-title', (document.getElementById('bs-flyer-title') || {}).value || '');
        } catch (e) {}
      }

      ['bs-flyer-title', 'bs-flyer-date', 'bs-flyer-venue', 'bs-flyer-details'].forEach(function(id) {
        var el = document.getElementById(id);
        if (el) el.addEventListener('input', renderPreview);
      });
      renderPreview();

      var dlBtn = document.getElementById('bs-download-svg');
      if (dlBtn) {
        dlBtn.addEventListener('click', function() {
          var svg = buildFlyerSvg();
          var blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
          var url = URL.createObjectURL(blob);
          activeObjectUrls.push(url);
          var a = document.createElement('a');
          a.href = url;
          a.download = cfg.orgSlug + '-flyer.svg';
          a.click();
          setTimeout(function() { URL.revokeObjectURL(url); }, 1000);
          var st = document.getElementById('bs-local-status');
          if (st) st.textContent = 'Downloaded flyer locally. Nothing was uploaded to any server.';
        });
      }

      var printBtn = document.getElementById('bs-print-flyer');
      if (printBtn) {
        printBtn.addEventListener('click', function() { window.print(); });
      }

      var subForm = document.getElementById('bs-submit-form');
      if (subForm) {
        subForm.addEventListener('submit', function(ev) {
          ev.preventDefault();
          var myGen = sessionGen;
          var fileInput = document.getElementById('bs-sub-file');
          var resultEl = document.getElementById('bs-sub-result');
          if (!fileInput || !fileInput.files || !fileInput.files[0]) return;
          var reader = new FileReader();
          reader.onload = function() {
            if (myGen !== sessionGen) return;
            var dataUrl = String(reader.result || '');
            var base64 = dataUrl.indexOf(',') >= 0 ? dataUrl.split(',')[1] : '';
            if (activeAbort) { try { activeAbort.abort(); } catch (e) {} }
            activeAbort = typeof AbortController !== 'undefined' ? new AbortController() : null;
            fetch(cfg.submitEndpoint, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              signal: activeAbort ? activeAbort.signal : undefined,
              body: JSON.stringify({
                taskId: subForm.querySelector('input[name="taskId"]').value,
                title: document.getElementById('bs-sub-title').value,
                altText: document.getElementById('bs-sub-alt').value,
                format: document.getElementById('bs-sub-format').value,
                contentBase64: base64
              })
            }).then(function(r){ return r.json().then(function(d){ return { ok: r.ok, d: d }; }); })
              .then(function(res) {
                if (myGen !== sessionGen) return;
                if (!res.ok) {
                  if (resultEl) resultEl.textContent = (res.d && res.d.error && res.d.error.message) || 'Submission failed.';
                  return;
                }
                if (resultEl) resultEl.textContent = 'Submitted for review. Save your private status token: ' + res.d.statusToken;
              }).catch(function(){});
          };
          reader.readAsDataURL(fileInput.files[0]);
        });
      }

      var checkBtn = document.getElementById('bs-check-status');
      if (checkBtn) {
        checkBtn.addEventListener('click', function() {
          var myGen = sessionGen;
          var token = (document.getElementById('bs-status-token') || {}).value || '';
          var out = document.getElementById('bs-status-output');
          if (activeAbort) { try { activeAbort.abort(); } catch (e) {} }
          activeAbort = typeof AbortController !== 'undefined' ? new AbortController() : null;
          fetch(cfg.statusEndpoint, {
            method: 'GET',
            headers: { 'x-submission-status-token': token.trim() },
            signal: activeAbort ? activeAbort.signal : undefined
          }).then(function(r){ return r.json().then(function(d){ return { status: r.status, d: d }; }); })
            .then(function(res) {
              if (myGen !== sessionGen) return;
              if (res.d && res.d.accessibleStatusText) {
                if (out) out.textContent = res.d.status.toUpperCase() + ': ' + res.d.accessibleStatusText;
              } else {
                if (out) out.textContent = (res.d && res.d.error && res.d.error.message) || 'Status unavailable.';
              }
            }).catch(function(){});
        });
      }

      var exitBtn = document.getElementById('bs-shared-exit');
      if (exitBtn) {
        exitBtn.addEventListener('click', function() {
          sessionGen += 1;
          if (activeAbort) { try { activeAbort.abort(); } catch (e) {} activeAbort = null; }
          var statusEl = document.getElementById('bs-exit-status');
          var failed = false;
          [sessionStorage, localStorage].forEach(function(store) {
            try {
              var keys = [];
              for (var i = 0; i < store.length; i++) {
                var k = store.key(i);
                if (k && k.indexOf(storagePrefix) === 0) keys.push(k);
              }
              keys.forEach(function(k) { store.removeItem(k); });
            } catch (e) {
              failed = true;
            }
          });
          var flyerForm = document.getElementById('bs-flyer-form');
          if (flyerForm && typeof flyerForm.reset === 'function') flyerForm.reset();
          var submitForm = document.getElementById('bs-submit-form');
          if (submitForm && typeof submitForm.reset === 'function') submitForm.reset();
          ['bs-flyer-title', 'bs-flyer-date', 'bs-flyer-venue', 'bs-flyer-details', 'bs-status-token'].forEach(function(id) {
            var input = document.getElementById(id);
            if (input) input.value = '';
          });
          var preview = document.getElementById('bs-flyer-preview');
          if (preview) preview.replaceChildren();
          while (activeObjectUrls.length) {
            var u = activeObjectUrls.pop();
            try { URL.revokeObjectURL(u); } catch (e) {}
          }
          ['bs-sub-result', 'bs-status-output', 'bs-local-status'].forEach(function(id) {
            var node = document.getElementById(id);
            if (node) node.textContent = '';
          });
          if (statusEl) {
            statusEl.textContent = failed
              ? 'Warning: browser storage could not be cleared automatically. Please close this private window and clear browser data manually.'
              : 'Cleared drafts, forms, preview, and status tokens for ' + cfg.organisationName + ' only. Remove any downloaded files from this device before leaving.';
          }
        });
      }
    })();
  </script>
</body>
</html>`;

  return { html, resolvedLocale };
}

function renderRecipientAdminHtml(bundle: PublicBrandSubset, nonce: string): string {
  const boot = safeJsonForScript({
    orgSlug: bundle.orgSlug,
    organisationName: bundle.organisationName,
    base: `/api/v1/branded-services/${encodeURIComponent(bundle.orgSlug)}/admin`,
  });
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(bundle.organisationName)} - Recipient Administration</title>
  <style nonce="${escapeHtml(nonce)}">
    body { font-family: system-ui, -apple-system, sans-serif; margin: 0; padding: 1.25rem; background: #f8fafc; color: #0f172a; line-height: 1.5; }
    main { max-width: 56rem; margin: 0 auto; }
    .card { background: #fff; border: 1px solid #cbd5e1; border-radius: 0.5rem; padding: 1rem; margin: 1rem 0; }
    .row { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; margin: 0.5rem 0; }
    .grid { display: grid; gap: 0.5rem; margin: 0.5rem 0; }
    label { display: grid; gap: 0.2rem; font-weight: 600; }
    input, button { font: inherit; padding: 0.45rem 0.7rem; }
    pre { white-space: pre-wrap; background: #f1f5f9; padding: 0.75rem; border-radius: 0.25rem; }
    ul { padding-left: 1.25rem; }
  </style>
</head>
<body data-recipient-admin-page="true" data-org-slug="${escapeHtml(bundle.orgSlug)}">
  <main>
    <h1>${escapeHtml(bundle.organisationName)} - Recipient Administration</h1>
    <p>Self-service administration using your organisation's recipient-owner token. No donor or Work member credentials are required.</p>

    <section class="card" aria-label="Recipient token sign-in">
      <div class="row">
        <input type="password" id="ra-token" placeholder="bsadm_..." autocomplete="off" aria-label="Recipient administrator token">
        <button type="button" id="ra-load">Load organisation</button>
      </div>
      <p id="ra-status" role="status" aria-live="polite"></p>
    </section>

    <section class="card" aria-label="Branding and contact update" id="ra-branding-section">
      <h2>Replace branding and contact details</h2>
      <form id="ra-branding-form" class="grid">
        <label>Organisation name <input type="text" id="ra-org-name" value="${escapeHtml(bundle.organisationName)}"></label>
        <label>Primary color (hex) <input type="text" id="ra-primary-color" value="${escapeHtml(bundle.theme.primaryColor)}"></label>
        <label>Support email <input type="email" id="ra-support-email" value="${escapeHtml(bundle.contact.supportEmail)}"></label>
        <label>Help URL <input type="url" id="ra-help-url" value="${escapeHtml(bundle.contact.helpUrl)}"></label>
        <div class="row"><button type="submit" id="ra-save-branding">Save branding and contact</button></div>
      </form>
    </section>

    <section class="card" aria-label="Public intake control" id="ra-intake-section">
      <h2>Public submission intake</h2>
      <div class="row">
        <input type="text" id="ra-intake-reason" placeholder="Pause notice shown to visitors" aria-label="Intake pause reason">
        <button type="button" id="ra-intake-pause">Pause public intake</button>
        <button type="button" id="ra-intake-resume">Resume public intake</button>
      </div>
    </section>

    <section class="card" aria-label="Submission moderation" id="ra-submissions-section">
      <h2>Submission moderation (review before public release)</h2>
      <ul id="ra-submissions-list"></ul>
    </section>

    <section class="card" aria-label="Ownership transfer" id="ra-transfer-section">
      <h2>Transfer organisation ownership</h2>
      <form id="ra-transfer-form" class="row">
        <input type="text" id="ra-new-owner-id" placeholder="New volunteer owner ID" required aria-label="New owner ID">
        <input type="text" id="ra-new-owner-name" placeholder="New volunteer owner name" required aria-label="New owner name">
        <button type="submit" id="ra-transfer-btn">Transfer ownership</button>
      </form>
      <div id="ra-new-token-box"></div>
    </section>

    <section class="card" aria-label="Export, restore, and retirement rehearsals">
      <h2>Export, restore, and retirement</h2>
      <div class="row">
        <button type="button" id="ra-export">Download export JSON</button>
        <button type="button" id="ra-restore">Rehearse restore</button>
        <button type="button" id="ra-retire">Rehearse retirement</button>
      </div>
      <pre id="ra-output"></pre>
    </section>
  </main>
  <script nonce="${escapeHtml(nonce)}">
    (function(){
      var cfg = ${boot};
      function call(path, method, body) {
        var token = (document.getElementById('ra-token') || {}).value || '';
        return fetch(cfg.base + path, {
          method: method || 'GET',
          headers: Object.assign({ 'x-branded-admin-token': token.trim() }, body !== undefined ? { 'content-type': 'application/json' } : {}),
          body: body !== undefined ? JSON.stringify(body) : undefined
        }).then(function(r){ return r.json().then(function(d){ return { ok: r.ok, d: d }; }); });
      }
      var statusEl = document.getElementById('ra-status');
      var outEl = document.getElementById('ra-output');
      var listEl = document.getElementById('ra-submissions-list');

      function renderSubmissions(subs) {
        listEl.replaceChildren();
        if (!subs || !subs.length) {
          var empty = document.createElement('li');
          empty.textContent = 'No submissions recorded.';
          listEl.append(empty);
          return;
        }
        subs.forEach(function(sub) {
          var li = document.createElement('li');
          var title = document.createElement('strong');
          title.textContent = sub.title + ' (' + sub.status + ', ' + sub.format + ') ';
          li.append(title);
          if (sub.status === 'pending') {
            var prevBtn = document.createElement('button');
            prevBtn.type = 'button';
            prevBtn.setAttribute('data-preview-submission', sub.id);
            prevBtn.textContent = 'Download inert preview';
            prevBtn.addEventListener('click', function() {
              var token = (document.getElementById('ra-token') || {}).value || '';
              fetch(cfg.base + '/submissions/' + encodeURIComponent(sub.id) + '/preview', {
                method: 'GET',
                headers: { 'x-branded-admin-token': token.trim() }
              }).then(function(r) {
                if (!r.ok) throw new Error('Preview failed (' + r.status + ')');
                return r.blob();
              }).then(function(blob) {
                var url = URL.createObjectURL(blob);
                var a = document.createElement('a');
                a.href = url;
                a.download = sub.id + '.' + sub.format;
                a.click();
                setTimeout(function() { URL.revokeObjectURL(url); }, 1000);
                statusEl.textContent = 'Downloaded inert preview for ' + sub.title + '.';
              }).catch(function(err) {
                statusEl.textContent = (err && err.message) || 'Preview unavailable.';
              });
            });
            var appBtn = document.createElement('button');
            appBtn.type = 'button';
            appBtn.textContent = 'Approve';
            appBtn.addEventListener('click', function() {
              call('/submissions/' + encodeURIComponent(sub.id) + '/review', 'POST', { decision: 'approve', note: 'Approved via recipient admin' })
                .then(function() { loadAll(); });
            });
            var rejBtn = document.createElement('button');
            rejBtn.type = 'button';
            rejBtn.textContent = 'Reject';
            rejBtn.addEventListener('click', function() {
              call('/submissions/' + encodeURIComponent(sub.id) + '/review', 'POST', { decision: 'reject', note: 'Rejected via recipient admin' })
                .then(function() { loadAll(); });
            });
            li.append(prevBtn, ' ', appBtn, ' ', rejBtn);
          }
          listEl.append(li);
        });
      }

      function loadAll() {
        return Promise.all([call('/overview', 'GET'), call('/submissions', 'GET')]).then(function(pair) {
          var ov = pair[0];
          var subs = pair[1];
          statusEl.textContent = ov.ok ? 'Loaded ' + ov.d.organisationName + ' (rev ' + ov.d.revision + ').' : ((ov.d.error && ov.d.error.message) || 'Failed');
          outEl.textContent = JSON.stringify(ov.d, null, 2);
          if (ov.ok && ov.d.publicBundle) {
            document.getElementById('ra-org-name').value = ov.d.publicBundle.organisationName || '';
            document.getElementById('ra-primary-color').value = (ov.d.publicBundle.theme && ov.d.publicBundle.theme.primaryColor) || '';
            document.getElementById('ra-support-email').value = (ov.d.publicBundle.contact && ov.d.publicBundle.contact.supportEmail) || '';
            document.getElementById('ra-help-url').value = (ov.d.publicBundle.contact && ov.d.publicBundle.contact.helpUrl) || '';
          }
          if (subs.ok) renderSubmissions(subs.d.submissions);
        });
      }

      document.getElementById('ra-load').addEventListener('click', loadAll);
      document.getElementById('ra-branding-form').addEventListener('submit', function(ev) {
        ev.preventDefault();
        call('/branding', 'PATCH', {
          organisationName: document.getElementById('ra-org-name').value.trim(),
          theme: { primaryColor: document.getElementById('ra-primary-color').value.trim() },
          contact: {
            supportEmail: document.getElementById('ra-support-email').value.trim(),
            helpUrl: document.getElementById('ra-help-url').value.trim()
          }
        }).then(function(res) {
          statusEl.textContent = res.ok ? 'Branding and contact updated.' : ((res.d.error && res.d.error.message) || 'Update failed');
          if (res.ok) loadAll();
        });
      });

      document.getElementById('ra-intake-pause').addEventListener('click', function() {
        call('/intake', 'PATCH', { enabled: false, pausedReason: document.getElementById('ra-intake-reason').value.trim() || null })
          .then(function(res) {
            statusEl.textContent = res.ok ? 'Public intake paused; pending submissions and local authoring preserved.' : ((res.d.error && res.d.error.message) || 'Pause failed');
          });
      });
      document.getElementById('ra-intake-resume').addEventListener('click', function() {
        call('/intake', 'PATCH', { enabled: true, pausedReason: null })
          .then(function(res) {
            statusEl.textContent = res.ok ? 'Public intake resumed.' : ((res.d.error && res.d.error.message) || 'Resume failed');
          });
      });

      document.getElementById('ra-transfer-form').addEventListener('submit', function(ev) {
        ev.preventDefault();
        call('/owner-transfer', 'POST', {
          newOwnerId: document.getElementById('ra-new-owner-id').value.trim(),
          newOwnerName: document.getElementById('ra-new-owner-name').value.trim()
        }).then(function(res) {
          var box = document.getElementById('ra-new-token-box');
          box.replaceChildren();
          if (!res.ok) {
            statusEl.textContent = (res.d.error && res.d.error.message) || 'Ownership transfer failed';
            return;
          }
          statusEl.textContent = 'Ownership transferred. Previous owner credentials revoked.';
          var code = document.createElement('code');
          code.textContent = res.d.newOwnerToken;
          var copyBtn = document.createElement('button');
          copyBtn.type = 'button';
          copyBtn.textContent = 'Copy new owner token';
          copyBtn.addEventListener('click', function() {
            if (navigator.clipboard) navigator.clipboard.writeText(res.d.newOwnerToken);
          });
          box.append('One-time new owner token: ', code, ' ', copyBtn);
          document.getElementById('ra-token').value = res.d.newOwnerToken;
        });
      });

      document.getElementById('ra-export').addEventListener('click', function() {
        call('/export', 'GET').then(function(res) {
          if (!res.ok) { statusEl.textContent = (res.d.error && res.d.error.message) || 'Export failed'; return; }
          var blob = new Blob([JSON.stringify(res.d, null, 2)], { type: 'application/json' });
          var url = URL.createObjectURL(blob);
          var a = document.createElement('a');
          a.href = url;
          a.download = cfg.orgSlug + '-export.json';
          a.click();
          setTimeout(function() { URL.revokeObjectURL(url); }, 1000);
          statusEl.textContent = 'Export downloaded (' + res.d.sha256.slice(0, 16) + ').';
        });
      });
      document.getElementById('ra-restore').addEventListener('click', function() {
        call('/rehearse/restore', 'POST', {}).then(function(res) {
          outEl.textContent = JSON.stringify(res.d, null, 2);
        });
      });
      document.getElementById('ra-retire').addEventListener('click', function() {
        call('/rehearse/retirement', 'POST', { execute: false }).then(function(res) {
          outEl.textContent = JSON.stringify(res.d, null, 2);
        });
      });
    })();
  </script>
</body>
</html>`;
}

function extractRecipientToken(req: IncomingMessage): string | null {
  const headerToken = req.headers['x-branded-admin-token'];
  if (typeof headerToken === 'string' && headerToken.trim()) return headerToken.trim();
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    const token = auth.slice(7).trim();
    if (token.startsWith('bsadm_')) return token;
  }
  return null;
}

function sendBrandedError(res: ServerResponse, err: unknown): void {
  if (err instanceof BrandedServiceError) {
    const extraHeaders =
      err.retryAfterSec !== undefined ? { 'retry-after': String(err.retryAfterSec) } : undefined;
    sendJson(res, err.status, { error: { code: err.code, message: err.message } }, extraHeaders);
    return;
  }
  const message = err instanceof Error ? err.message : 'Branded service error';
  sendError(res, 400, 'BAD_REQUEST', message);
}

function inertHeadersFor(mimeType: string, filename: string): Record<string, string> {
  const forceDownload = mimeType === 'image/svg+xml' || mimeType === 'application/pdf';
  return {
    ...INERT_BYTE_HEADERS,
    'content-disposition': `${forceDownload ? 'attachment' : 'inline'}; filename="${filename.replaceAll('"', '')}"`,
  };
}

export function registerBrandedServiceRoutes(
  router: Router,
  deps: BrandedServicesRouteDeps,
): { store: BrandedServicesStore | null; enabled: () => boolean } {
  const cfg = brandedServicesConfig(deps.config);
  const enabled = () => cfg.enabled;

  // B4: When disabled (default SUSE rollout), register ZERO routes.
  if (!cfg.enabled) {
    return { store: null, enabled };
  }

  const resolvedStateDir =
    deps.stateDir !== undefined
      ? deps.stateDir
      : (cfg.stateDir ?? (deps.config.instance?.pack ? `${deps.config.instance.pack}/.branded-services` : null));

  const store = new BrandedServicesStore(cfg, deps.now, resolvedStateDir);
  if (deps.initialPacks?.length) {
    for (const pack of deps.initialPacks) {
      if (!store.listOrganisations(pack.orgSlug).length) {
        store.provisionOrganisation(pack, 'bootstrap');
      }
    }
  }

  const trustedHops = deps.config.rateLimit?.trustedProxyHops ?? 0;

  async function authorizeOrgAdmin(
    req: IncomingMessage,
    res: ServerResponse,
    targetSlug: string,
    opts: { scope?: 'branding' | 'full' | 'owner' } = {},
  ): Promise<{ actor: string; mode: 'recipient-admin' | 'work-admin'; orgSlug?: string } | null> {
    const scope = opts.scope ?? 'full';
    const rawToken = extractRecipientToken(req);
    if (rawToken) {
      const admin = store.authenticateRecipientAdmin(rawToken);
      if (!admin) {
        sendError(res, 401, 'INVALID_RECIPIENT_TOKEN', 'Recipient administrator credential is invalid or revoked.');
        return null;
      }
      if (admin.orgSlug !== targetSlug) {
        sendError(
          res,
          403,
          'CROSS_ORG_DENIED',
          'This recipient administrator credential cannot access another organisation.',
        );
        return null;
      }
      if (scope === 'owner' && admin.role !== 'recipient-owner') {
        sendError(res, 403, 'OWNER_ONLY', 'Only the organisation recipient owner may perform this action.');
        return null;
      }
      return { actor: `recipient:${admin.id}`, mode: 'recipient-admin', orgSlug: admin.orgSlug };
    }

    const workAdmin = deps.currentWorkAdmin ? await deps.currentWorkAdmin(req) : null;
    if (workAdmin) {
      const isOwnerOrAdmin = workAdmin.role === 'owner' || workAdmin.role === 'admin' || Boolean(workAdmin.canConfigure);
      const canEditBrand = Boolean(workAdmin.canEditBrand);
      if (isOwnerOrAdmin) {
        return { actor: `work:${workAdmin.id}`, mode: 'work-admin' };
      }
      if (scope === 'branding' && canEditBrand) {
        return { actor: `work:${workAdmin.id}`, mode: 'work-admin' };
      }
      if (canEditBrand) {
        sendError(res, 403, 'FORBIDDEN', 'Brand-edit permission is limited to public branding updates and cannot access submissions, audit logs, exports, or ownership controls.');
        return null;
      }
    }
    sendError(res, 401, 'UNAUTHORIZED', 'Recipient administrator or staff authentication is required.');
    return null;
  }

  // ── Public visitor landing & bundles (anonymous, zero private leakage) ────

  const handleServicePage = async (
    req: IncomingMessage,
    res: ServerResponse,
    ctx: { params: Record<string, string>; url: URL },
    headOnly: boolean,
  ) => {
    try {
      const bundle = store.getPublicBundle(ctx.params.slug ?? '');
      const nonce = randomBytes(16).toString('base64');
      const { html, resolvedLocale } = renderPublicServiceHtml(
        bundle,
        ctx.url.searchParams.get('lang') ?? undefined,
        nonce,
      );
      const etag = `"page:${bundle.cacheKey}:${resolvedLocale}"`;
      if (matchesEtag(req.headers['if-none-match'], etag)) {
        res.writeHead(304, { etag, 'content-type': 'text/html; charset=utf-8' });
        res.end();
        return;
      }
      const bytes = Buffer.from(html, 'utf8');
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-length': String(bytes.length),
        etag,
        'x-branded-cache-key': bundle.cacheKey,
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
        'content-security-policy': `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; img-src 'self' data: blob:; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
      });
      res.end(headOnly ? undefined : bytes);
    } catch (err) {
      sendBrandedError(res, err);
    }
  };

  router.add('GET', '/api/v1/branded-services/:slug/page', (req, res, ctx) => handleServicePage(req, res, ctx, false), { delivery: 'public-revalidate' });
  router.add('HEAD', '/api/v1/branded-services/:slug/page', (req, res, ctx) => handleServicePage(req, res, ctx, true), { delivery: 'public-revalidate' });

  // Dedicated recipient-admin entrance that works WITHOUT a Work member session (B7).
  router.add('GET', '/api/v1/branded-services/:slug/admin-page', async (_req, res, ctx) => {
    try {
      const bundle = store.getPublicBundle(ctx.params.slug ?? '');
      const nonce = randomBytes(16).toString('base64');
      const html = renderRecipientAdminHtml(bundle, nonce);
      const bytes = Buffer.from(html, 'utf8');
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-length': String(bytes.length),
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
        'content-security-policy': `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
      });
      res.end(bytes);
    } catch (err) {
      sendBrandedError(res, err);
    }
  }, { delivery: 'person-private' });

  const handlePublicBundle = async (req: IncomingMessage, res: ServerResponse, ctx: { params: Record<string, string> }, headOnly: boolean) => {
    try {
      const bundle = store.getPublicBundle(ctx.params.slug ?? '');
      if (matchesEtag(req.headers['if-none-match'], bundle.etag)) {
        res.writeHead(304, { etag: bundle.etag, 'x-branded-cache-key': bundle.cacheKey });
        res.end();
        return;
      }
      if (headOnly) {
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          etag: bundle.etag,
          'x-branded-cache-key': bundle.cacheKey,
        });
        res.end();
        return;
      }
      sendJson(res, 200, bundle, { etag: bundle.etag, 'x-branded-cache-key': bundle.cacheKey });
    } catch (err) {
      sendBrandedError(res, err);
    }
  };

  router.add('GET', '/api/v1/branded-services/:slug/public', (req, res, ctx) => handlePublicBundle(req, res, ctx, false), { delivery: 'public-revalidate' });
  router.add('HEAD', '/api/v1/branded-services/:slug/public', (req, res, ctx) => handlePublicBundle(req, res, ctx, true), { delivery: 'public-revalidate' });

  const handleOfflineManifest = async (req: IncomingMessage, res: ServerResponse, ctx: { params: Record<string, string> }, headOnly: boolean) => {
    try {
      const manifest = store.getOfflineManifest(ctx.params.slug ?? '');
      if (matchesEtag(req.headers['if-none-match'], manifest.etag)) {
        res.writeHead(304, { etag: manifest.etag, 'x-branded-cache-key': manifest.cacheKey });
        res.end();
        return;
      }
      if (headOnly) {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', etag: manifest.etag, 'x-branded-cache-key': manifest.cacheKey });
        res.end();
        return;
      }
      sendJson(res, 200, manifest, { etag: manifest.etag, 'x-branded-cache-key': manifest.cacheKey });
    } catch (err) {
      sendBrandedError(res, err);
    }
  };

  router.add('GET', '/api/v1/branded-services/:slug/offline-manifest', (req, res, ctx) => handleOfflineManifest(req, res, ctx, false), { delivery: 'public-revalidate' });
  router.add('HEAD', '/api/v1/branded-services/:slug/offline-manifest', (req, res, ctx) => handleOfflineManifest(req, res, ctx, true), { delivery: 'public-revalidate' });

  // B1: Serve every recipient-controlled public asset with INERT_BYTE_HEADERS + attachment for SVG/PDF.
  const handlePublicAsset = async (req: IncomingMessage, res: ServerResponse, ctx: { params: Record<string, string> }, headOnly: boolean) => {
    try {
      const asset = store.getPublicAsset(ctx.params.slug ?? '', ctx.params.assetId ?? '');
      const inert = inertHeadersFor(asset.mimeType, asset.id);
      if (matchesEtag(req.headers['if-none-match'], asset.etag)) {
        res.writeHead(304, { ...inert, etag: asset.etag, 'x-branded-cache-key': asset.cacheKey });
        res.end();
        return;
      }
      res.writeHead(200, {
        ...inert,
        'content-type': asset.mimeType,
        'content-length': String(asset.content.length),
        etag: asset.etag,
        'x-branded-cache-key': asset.cacheKey,
      });
      res.end(headOnly ? undefined : asset.content);
    } catch (err) {
      sendBrandedError(res, err);
    }
  };

  router.add('GET', '/api/v1/branded-services/:slug/assets/:assetId', (req, res, ctx) => handlePublicAsset(req, res, ctx, false), { delivery: 'public-revalidate' });
  router.add('HEAD', '/api/v1/branded-services/:slug/assets/:assetId', (req, res, ctx) => handlePublicAsset(req, res, ctx, true), { delivery: 'public-revalidate' });

  const handleReleasedList = async (_req: IncomingMessage, res: ServerResponse, ctx: { params: Record<string, string> }, headOnly: boolean) => {
    try {
      const slug = ctx.params.slug ?? '';
      const released = store.listReleasedSubmissions(slug);
      if (headOnly) {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end();
        return;
      }
      sendJson(res, 200, { orgSlug: slug, released });
    } catch (err) {
      sendBrandedError(res, err);
    }
  };

  router.add('GET', '/api/v1/branded-services/:slug/released', (req, res, ctx) => handleReleasedList(req, res, ctx, false), { delivery: 'public-revalidate' });
  router.add('HEAD', '/api/v1/branded-services/:slug/released', (req, res, ctx) => handleReleasedList(req, res, ctx, true), { delivery: 'public-revalidate' });

  // ── Public opt-in submission intake & accessible status lookup ────────────

  router.add('POST', '/api/v1/branded-services/:slug/submissions', async (req, res, ctx) => {
    try {
      const body = await readJson(req, cfg.defaultMaxSubmissionBytes * 2);
      const key = clientIp(req, trustedHops);
      const receipt = store.submitPublicContribution(ctx.params.slug ?? '', body, key);
      sendJson(res, 201, receipt, { 'cache-control': 'no-store' });
    } catch (err) {
      sendBrandedError(res, err);
    }
  });

  // Header-only status token lookup (`x-submission-status-token`); query-string tokens rejected.
  router.add('GET', '/api/v1/branded-services/:slug/submissions/status', async (req, res, ctx) => {
    try {
      if (ctx.url.searchParams.has('token')) {
        return sendError(
          res,
          400,
          'TOKEN_IN_QUERY_FORBIDDEN',
          'Send the submission status token in the x-submission-status-token header, not in the URL query string.',
        );
      }
      const headerToken = req.headers['x-submission-status-token'];
      const rawToken = typeof headerToken === 'string' ? headerToken.trim() : '';
      const status = store.lookupSubmissionStatus(ctx.params.slug ?? '', rawToken);
      const httpStatus = status.status === 'expired' ? 410 : 200;
      sendJson(res, httpStatus, status, { 'cache-control': 'no-store' });
    } catch (err) {
      sendBrandedError(res, err);
    }
  }, { delivery: 'person-private' });

  // ── Recipient self-service & staff administration (NO donor creds needed) ─

  router.add('GET', '/api/v1/branded-services', async (req, res) => {
    const rawToken = extractRecipientToken(req);
    if (rawToken) {
      const admin = store.authenticateRecipientAdmin(rawToken);
      if (!admin) return sendError(res, 401, 'INVALID_RECIPIENT_TOKEN', 'Recipient administrator credential is invalid or revoked.');
      return sendJson(res, 200, { organisations: store.listOrganisations(admin.orgSlug) }, { 'cache-control': 'no-store' });
    }
    const workAdmin = deps.currentWorkAdmin ? await deps.currentWorkAdmin(req) : null;
    if (!workAdmin || !(workAdmin.role === 'owner' || workAdmin.role === 'admin' || workAdmin.canConfigure || workAdmin.canEditBrand)) {
      return sendError(res, 401, 'UNAUTHORIZED', 'Authentication is required to list branded services.');
    }
    sendJson(res, 200, { organisations: store.listOrganisations() }, { 'cache-control': 'no-store' });
  }, { delivery: 'person-private' });

  router.add('POST', '/api/v1/branded-services/organisations', async (req, res) => {
    const workAdmin = deps.currentWorkAdmin ? await deps.currentWorkAdmin(req) : null;
    if (!workAdmin || !(workAdmin.role === 'owner' || workAdmin.role === 'admin' || workAdmin.canConfigure)) {
      return sendError(res, 403, 'FORBIDDEN', 'Only an instance owner or administrator may provision a new organisation.');
    }
    try {
      const body = (await readJson(req)) as OrganisationPackSource;
      const provisioned = store.provisionOrganisation(body, `work:${workAdmin.id}`);
      if (deps.audit) {
        await deps.audit(`user:${workAdmin.id}`, 'branded_service.provision', provisioned.orgSlug, {
          revision: provisioned.revision,
        });
      }
      sendJson(res, 201, provisioned, { 'cache-control': 'no-store' });
    } catch (err) {
      sendBrandedError(res, err);
    }
  });

  router.add('GET', '/api/v1/branded-services/:slug/admin/overview', async (req, res, ctx) => {
    const slug = ctx.params.slug ?? '';
    const auth = await authorizeOrgAdmin(req, res, slug, { scope: 'branding' });
    if (!auth) return;
    try {
      sendJson(res, 200, store.getAdminOverview(slug), { 'cache-control': 'no-store' });
    } catch (err) {
      sendBrandedError(res, err);
    }
  }, { delivery: 'person-private' });

  router.add('PATCH', '/api/v1/branded-services/:slug/admin/branding', async (req, res, ctx) => {
    const slug = ctx.params.slug ?? '';
    const auth = await authorizeOrgAdmin(req, res, slug, { scope: 'branding' });
    if (!auth) return;
    try {
      const body = (await readJson(req)) as Parameters<BrandedServicesStore['updateBrandingAndContact']>[1];
      const updated = store.updateBrandingAndContact(slug, body, auth.actor);
      sendJson(res, 200, { publicBundle: updated, donorCredentialsRequired: false }, { 'cache-control': 'no-store' });
    } catch (err) {
      sendBrandedError(res, err);
    }
  });

  router.add('POST', '/api/v1/branded-services/:slug/admin/assets/:assetId/revoke', async (req, res, ctx) => {
    const slug = ctx.params.slug ?? '';
    const auth = await authorizeOrgAdmin(req, res, slug, { scope: 'branding' });
    if (!auth) return;
    try {
      const body = ((await readJson(req)) ?? {}) as { reason?: string };
      const updated = store.revokeBrandAsset(slug, ctx.params.assetId ?? '', auth.actor, body.reason);
      sendJson(res, 200, { publicBundle: updated }, { 'cache-control': 'no-store' });
    } catch (err) {
      sendBrandedError(res, err);
    }
  });

  router.add('PATCH', '/api/v1/branded-services/:slug/admin/intake', async (req, res, ctx) => {
    const slug = ctx.params.slug ?? '';
    const auth = await authorizeOrgAdmin(req, res, slug);
    if (!auth) return;
    try {
      const body = (await readJson(req)) as { enabled?: boolean; pausedReason?: string | null };
      if (typeof body.enabled !== 'boolean') {
        return sendError(res, 400, 'INVALID_INTAKE', 'enabled must be true or false.');
      }
      const updated = store.setIntakeEnabled(slug, body.enabled, body.pausedReason ?? null, auth.actor);
      sendJson(res, 200, { publicBundle: updated }, { 'cache-control': 'no-store' });
    } catch (err) {
      sendBrandedError(res, err);
    }
  });

  router.add('GET', '/api/v1/branded-services/:slug/admin/submissions', async (req, res, ctx) => {
    const slug = ctx.params.slug ?? '';
    const auth = await authorizeOrgAdmin(req, res, slug);
    if (!auth) return;
    try {
      sendJson(res, 200, { orgSlug: slug, submissions: store.listAdminSubmissions(slug) }, { 'cache-control': 'no-store' });
    } catch (err) {
      sendBrandedError(res, err);
    }
  }, { delivery: 'person-private' });

  // Isolated inert preview for staff reviewers before approving a submission.
  router.add('GET', '/api/v1/branded-services/:slug/admin/submissions/:submissionId/preview', async (req, res, ctx) => {
    const slug = ctx.params.slug ?? '';
    const auth = await authorizeOrgAdmin(req, res, slug);
    if (!auth) return;
    try {
      const preview = store.getSubmissionPreview(slug, ctx.params.submissionId ?? '');
      res.writeHead(200, {
        ...inertHeadersFor(preview.mimeType, preview.filename),
        'content-type': preview.mimeType,
        'content-length': String(preview.bytes.length),
        'cache-control': 'no-store',
      });
      res.end(preview.bytes);
    } catch (err) {
      sendBrandedError(res, err);
    }
  }, { delivery: 'person-private' });

  router.add('POST', '/api/v1/branded-services/:slug/admin/submissions/:submissionId/review', async (req, res, ctx) => {
    const slug = ctx.params.slug ?? '';
    const auth = await authorizeOrgAdmin(req, res, slug);
    if (!auth) return;
    try {
      const body = (await readJson(req)) as { decision?: string; note?: string };
      if (body.decision !== 'approve' && body.decision !== 'reject') {
        return sendError(res, 400, 'INVALID_DECISION', 'decision must be approve or reject.');
      }
      const reviewed = store.reviewSubmission(slug, ctx.params.submissionId ?? '', body.decision, body.note ?? '', auth.actor);
      sendJson(res, 200, { submission: reviewed }, { 'cache-control': 'no-store' });
    } catch (err) {
      sendBrandedError(res, err);
    }
  });

  router.add('GET', '/api/v1/branded-services/:slug/admin/audit', async (req, res, ctx) => {
    const slug = ctx.params.slug ?? '';
    const auth = await authorizeOrgAdmin(req, res, slug);
    if (!auth) return;
    try {
      sendJson(res, 200, { orgSlug: slug, entries: store.listOrgAudit(slug) }, { 'cache-control': 'no-store' });
    } catch (err) {
      sendBrandedError(res, err);
    }
  }, { delivery: 'person-private' });

  router.add('GET', '/api/v1/branded-services/:slug/admin/support', async (req, res, ctx) => {
    const slug = ctx.params.slug ?? '';
    const auth = await authorizeOrgAdmin(req, res, slug);
    if (!auth) return;
    try {
      sendJson(res, 200, store.getOrgSupportView(slug), { 'cache-control': 'no-store' });
    } catch (err) {
      sendBrandedError(res, err);
    }
  }, { delivery: 'person-private' });

  // B2: Owner-only ownership transfer with unconditional revocation of previous owner credentials.
  router.add('POST', '/api/v1/branded-services/:slug/admin/owner-transfer', async (req, res, ctx) => {
    const slug = ctx.params.slug ?? '';
    const auth = await authorizeOrgAdmin(req, res, slug, { scope: 'owner' });
    if (!auth) return;
    try {
      const body = (await readJson(req)) as { newOwnerId: string; newOwnerName: string };
      const result = store.transferOwnership(slug, body, auth.actor);
      sendJson(res, 200, result, { 'cache-control': 'no-store' });
    } catch (err) {
      sendBrandedError(res, err);
    }
  });

  router.add('POST', '/api/v1/branded-services/:slug/admin/rehearse/restore', async (req, res, ctx) => {
    const slug = ctx.params.slug ?? '';
    const auth = await authorizeOrgAdmin(req, res, slug);
    if (!auth) return;
    try {
      const result = store.rehearseRestore(slug, auth.actor);
      sendJson(res, 200, result, { 'cache-control': 'no-store' });
    } catch (err) {
      sendBrandedError(res, err);
    }
  });

  router.add('GET', '/api/v1/branded-services/:slug/admin/export', async (req, res, ctx) => {
    const slug = ctx.params.slug ?? '';
    const auth = await authorizeOrgAdmin(req, res, slug);
    if (!auth) return;
    try {
      const packet = store.exportOrganisationData(slug, auth.actor);
      sendJson(res, 200, packet, { 'cache-control': 'no-store' });
    } catch (err) {
      sendBrandedError(res, err);
    }
  }, { delivery: 'person-private' });

  // B2: Owner-only retirement rehearsal / execution.
  router.add('POST', '/api/v1/branded-services/:slug/admin/rehearse/retirement', async (req, res, ctx) => {
    const slug = ctx.params.slug ?? '';
    const auth = await authorizeOrgAdmin(req, res, slug, { scope: 'owner' });
    if (!auth) return;
    try {
      const body = ((await readJson(req)) ?? {}) as { execute?: boolean };
      const result = store.rehearseRetirement(slug, auth.actor, body.execute === true);
      sendJson(res, 200, result, { 'cache-control': 'no-store' });
    } catch (err) {
      sendBrandedError(res, err);
    }
  });

  return { store, enabled };
}
