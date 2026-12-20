// SPDX-License-Identifier: MPL-2.0
/**
 * Plan 91: Recipient self-service administration console module for isolated
 * public branded services (NGOs and open source projects).
 *
 * Opt-in only: registered strictly when `session.capabilities.brandedServices`
 * is true. Uses safe DOM construction (no innerHTML) and passes plain objects
 * to `api()` so request bodies are never double-encoded.
 */

function headersFor(recipientToken, hasBody) {
  const headers = {};
  if (hasBody) headers['content-type'] = 'application/json';
  if (recipientToken && String(recipientToken).trim()) {
    headers['x-branded-admin-token'] = String(recipientToken).trim();
  }
  return headers;
}

async function callBrandedApi(api, path, opts = {}, recipientToken = '') {
  const hasBody = opts.body !== undefined;
  const headers = { ...(opts.headers || {}), ...headersFor(recipientToken, hasBody) };
  return api(path, { ...opts, headers });
}

export async function renderBrandedServicesView(main, params = new URLSearchParams(), deps = {}) {
  const { el, api, toast = () => {} } = deps;
  const root = el('section', { class: 'stack bs-admin-view', 'aria-label': 'Branded services administration' });
  main.append(root);

  let recipientToken = '';
  let selectedSlug = params?.get?.('service') || '';

  const statusLive = el('div', { class: 'sub', role: 'status', 'aria-live': 'polite' });
  const tokenInput = el('input', {
    type: 'password',
    placeholder: 'Optional recipient-admin token (bsadm_...) for self-service without donor credentials',
    autocomplete: 'off',
    'aria-label': 'Recipient administrator token',
  });
  const orgSelect = el('select', { 'aria-label': 'Select organisation service' });
  const contentHost = el('div', { class: 'stack' });

  const loadBtn = el('button', {
    type: 'button',
    class: 'btn primary',
    onclick: () => refresh(),
  }, 'Load organisation');

  root.append(
    el('header', { class: 'card stack' },
      el('h2', { class: 'flush' }, 'Branded services (future opt-in pilot)'),
      el('p', { class: 'sub flush' }, 'Possible 2027 pilot only. No organisation, date, or donation is committed. Recipient administrators can also sign in directly at /api/v1/branded-services/<slug>/admin-page without a Work member session.'),
      el('div', { class: 'row' }, tokenInput, orgSelect, loadBtn),
      statusLive,
    ),
    contentHost,
  );

  async function refresh() {
    recipientToken = tokenInput.value.trim();
    contentHost.replaceChildren();
    statusLive.textContent = 'Loading branded services...';
    let list;
    try {
      list = await callBrandedApi(api, '/api/v1/branded-services', { method: 'GET' }, recipientToken);
    } catch (err) {
      statusLive.textContent = err?.message || 'Branded services are disabled or unavailable.';
      return;
    }

    const orgs = Array.isArray(list?.organisations) ? list.organisations : [];
    orgSelect.replaceChildren(
      ...orgs.map((o) => el('option', { value: o.orgSlug, selected: o.orgSlug === selectedSlug ? 'selected' : null }, `${o.organisationName} (${o.orgSlug})`)),
    );
    if (!orgs.length) {
      statusLive.textContent = 'No organisations provisioned in this view.';
      return;
    }
    if (!selectedSlug || !orgs.some((o) => o.orgSlug === selectedSlug)) {
      selectedSlug = orgs[0].orgSlug;
      orgSelect.value = selectedSlug;
    }

    const slug = encodeURIComponent(selectedSlug);
    const [overview, submissionsData, supportView] = await Promise.all([
      callBrandedApi(api, `/api/v1/branded-services/${slug}/admin/overview`, { method: 'GET' }, recipientToken),
      callBrandedApi(api, `/api/v1/branded-services/${slug}/admin/submissions`, { method: 'GET' }, recipientToken),
      callBrandedApi(api, `/api/v1/branded-services/${slug}/admin/support`, { method: 'GET' }, recipientToken),
    ]);

    statusLive.textContent = `Loaded ${overview.organisationName} (revision ${overview.revision}). Donor credentials required: no.`;
    renderOverviewCard(overview);
    renderBrandingAndContactCard(overview);
    renderIntakeControlCard(overview);
    renderSubmissionsReviewCard(overview, submissionsData?.submissions || []);
    renderGovernanceAndRehearsalCard(overview, supportView);
  }

  function renderOverviewCard(overview) {
    const pub = overview.publicBundle;
    const assetsList = el('ul', { class: 'stack' },
      ...(pub.approvedAssets || []).map((asset) => el('li', { class: 'row' },
        el('span', {}, `${asset.label} (${asset.id}, ${asset.licence})`),
        el('button', {
          type: 'button',
          class: 'btn',
          onclick: async () => {
            await callBrandedApi(
              api,
              `/api/v1/branded-services/${encodeURIComponent(overview.orgSlug)}/admin/assets/${encodeURIComponent(asset.id)}/revoke`,
              { method: 'POST', body: { reason: 'Revoked via recipient admin console' } },
              recipientToken,
            );
            toast(`Revoked ${asset.id} from public bundle.`);
            await refresh();
          },
        }, 'Revoke asset'),
      )),
    );

    contentHost.append(
      el('section', { class: 'card stack', 'aria-label': 'Public bundle overview' },
        el('h3', { class: 'flush' }, `${overview.organisationName} public subset`),
        el('p', { class: 'sub flush' }, `Cache key: ${pub.cacheKey} | ETag: ${pub.etag} | Public landing: /api/v1/branded-services/${overview.orgSlug}/page | Recipient entrance: ${pub.recipientAdminUrl}`),
        el('p', { class: 'sub flush' }, `Active public assets: ${overview.counts.publicAssets} | Revoked: ${overview.counts.revokedAssets} | Pending submissions: ${overview.counts.pending}`),
        assetsList,
      ),
    );
  }

  function renderBrandingAndContactCard(overview) {
    const pub = overview.publicBundle;
    const nameInput = el('input', { type: 'text', value: pub.organisationName, 'aria-label': 'Organisation name' });
    const colorInput = el('input', { type: 'text', value: pub.theme.primaryColor, 'aria-label': 'Primary brand color' });
    const emailInput = el('input', { type: 'email', value: pub.contact.supportEmail, 'aria-label': 'Support email' });
    const helpUrlInput = el('input', { type: 'url', value: pub.contact.helpUrl, 'aria-label': 'Help URL' });

    const saveBtn = el('button', {
      type: 'button',
      class: 'btn primary',
      onclick: async () => {
        await callBrandedApi(
          api,
          `/api/v1/branded-services/${encodeURIComponent(overview.orgSlug)}/admin/branding`,
          {
            method: 'PATCH',
            body: {
              organisationName: nameInput.value.trim(),
              theme: { primaryColor: colorInput.value.trim() },
              contact: { supportEmail: emailInput.value.trim(), helpUrl: helpUrlInput.value.trim() },
            },
          },
          recipientToken,
        );
        toast('Updated public branding and contact details.');
        await refresh();
      },
    }, 'Save branding and contact');

    contentHost.append(
      el('section', { class: 'card stack', 'aria-label': 'Branding and contact self-service' },
        el('h3', { class: 'flush' }, 'Replace branding and contact details'),
        el('label', {}, 'Organisation name', nameInput),
        el('label', {}, 'Primary color (hex)', colorInput),
        el('label', {}, 'Support email', emailInput),
        el('label', {}, 'Help URL', helpUrlInput),
        el('div', { class: 'row' }, saveBtn),
      ),
    );
  }

  function renderIntakeControlCard(overview) {
    const intake = overview.publicBundle.intakeStatus;
    const reasonInput = el('input', {
      type: 'text',
      value: intake.pausedReason || '',
      placeholder: 'Plain-language reason shown while intake is paused',
      'aria-label': 'Intake pause reason',
    });

    const toggleBtn = el('button', {
      type: 'button',
      class: 'btn',
      'data-intake-toggle': intake.enabled ? 'pause' : 'resume',
      onclick: async () => {
        await callBrandedApi(
          api,
          `/api/v1/branded-services/${encodeURIComponent(overview.orgSlug)}/admin/intake`,
          {
            method: 'PATCH',
            body: { enabled: !intake.enabled, pausedReason: reasonInput.value.trim() || null },
          },
          recipientToken,
        );
        toast(intake.enabled ? 'Public intake paused; pending submissions and local authoring preserved.' : 'Public intake resumed.');
        await refresh();
      },
    }, intake.enabled ? 'Pause public intake' : 'Resume public intake');

    contentHost.append(
      el('section', { class: 'card stack', 'aria-label': 'Public intake control' },
        el('h3', { class: 'flush' }, 'Public submission intake'),
        el('p', { class: 'sub flush' }, intake.enabled
          ? 'Public intake is active. Pausing rejects new uploads without losing pending submissions or disabling local anonymous authoring.'
          : 'Public intake is paused. Existing pending submissions remain intact and local anonymous authoring stays active.'),
        el('label', {}, 'Pause notice', reasonInput),
        el('div', { class: 'row' }, toggleBtn),
      ),
    );
  }

  function renderSubmissionsReviewCard(overview, submissions) {
    const rows = submissions.length
      ? submissions.map((sub) => {
          const previewHref = `/api/v1/branded-services/${encodeURIComponent(overview.orgSlug)}/admin/submissions/${encodeURIComponent(sub.id)}/preview`;
          const actions = sub.status === 'pending'
            ? el('div', { class: 'row' },
                el('a', { class: 'btn', href: previewHref, target: '_blank', rel: 'noopener noreferrer' }, 'Inspect inert preview'),
                el('button', {
                  type: 'button',
                  class: 'btn primary',
                  onclick: async () => {
                    await callBrandedApi(
                      api,
                      `/api/v1/branded-services/${encodeURIComponent(overview.orgSlug)}/admin/submissions/${encodeURIComponent(sub.id)}/review`,
                      { method: 'POST', body: { decision: 'approve', note: 'Approved by organisation reviewer' } },
                      recipientToken,
                    );
                    toast(`Approved ${sub.title}.`);
                    await refresh();
                  },
                }, 'Approve for release'),
                el('button', {
                  type: 'button',
                  class: 'btn',
                  onclick: async () => {
                    await callBrandedApi(
                      api,
                      `/api/v1/branded-services/${encodeURIComponent(overview.orgSlug)}/admin/submissions/${encodeURIComponent(sub.id)}/review`,
                      { method: 'POST', body: { decision: 'reject', note: 'Rejected by organisation reviewer' } },
                      recipientToken,
                    );
                    toast(`Rejected ${sub.title}.`);
                    await refresh();
                  },
                }, 'Reject'),
              )
            : el('span', { class: 'sub' }, `Status: ${sub.status}`);
          return el('li', { class: 'card stack' },
            el('strong', {}, `${sub.title} (${sub.format.toUpperCase()}, ${sub.sizeBytes} bytes)`),
            el('p', { class: 'sub flush' }, `Alt text: ${sub.altText}`),
            actions,
          );
        })
      : [el('li', { class: 'sub' }, 'No community submissions recorded for this organisation.')];

    contentHost.append(
      el('section', { class: 'card stack', 'aria-label': 'Submission review queue' },
        el('h3', { class: 'flush' }, 'Mandatory staff review before release'),
        el('ul', { class: 'stack' }, ...rows),
      ),
    );
  }

  function renderGovernanceAndRehearsalCard(overview, supportView) {
    const gov = overview.governance;
    const outputEl = el('pre', { class: 'sub', 'data-rehearsal-output': 'true' }, '');
    const tokenOutputHost = el('div', { class: 'stack', 'data-owner-token-host': 'true' });
    const newOwnerId = el('input', { type: 'text', placeholder: 'New volunteer owner ID', 'aria-label': 'New owner ID' });
    const newOwnerName = el('input', { type: 'text', placeholder: 'New volunteer owner display name', 'aria-label': 'New owner display name' });

    const transferBtn = el('button', {
      type: 'button',
      class: 'btn',
      onclick: async () => {
        const res = await callBrandedApi(
          api,
          `/api/v1/branded-services/${encodeURIComponent(overview.orgSlug)}/admin/owner-transfer`,
          { method: 'POST', body: { newOwnerId: newOwnerId.value.trim(), newOwnerName: newOwnerName.value.trim() } },
          recipientToken,
        );
        outputEl.textContent = `Owner transferred to ${res.newOwnerName}. Previous owner credentials revoked. Donor credentials required: ${res.donorCredentialsRequired}.`;
        tokenOutputHost.replaceChildren();
        if (res.newOwnerToken) {
          const tokenCode = el('code', { 'data-new-owner-token': 'true' }, res.newOwnerToken);
          const copyBtn = el('button', {
            type: 'button',
            class: 'btn',
            onclick: async () => {
              try {
                await navigator.clipboard?.writeText(res.newOwnerToken);
                toast('Copied one-time new owner token.');
              } catch {
                toast('Copy failed; select the token manually.');
              }
            },
          }, 'Copy new owner token');
          tokenOutputHost.append(
            el('p', { class: 'sub flush' }, 'One-time new owner token (save securely; shown once): ', tokenCode, ' ', copyBtn),
          );
          if (recipientToken) {
            tokenInput.value = res.newOwnerToken;
            recipientToken = res.newOwnerToken;
          }
        }
        toast('Owner transfer completed.');
      },
    }, 'Transfer ownership');

    const restoreBtn = el('button', {
      type: 'button',
      class: 'btn',
      onclick: async () => {
        const res = await callBrandedApi(
          api,
          `/api/v1/branded-services/${encodeURIComponent(overview.orgSlug)}/admin/rehearse/restore`,
          { method: 'POST', body: {} },
          recipientToken,
        );
        outputEl.textContent = `Restore rehearsal verified=${res.verified}, revision=${res.restoredRevision}, assetsReadable=${res.allAssetsReadable}, liveStateModified=${res.liveStateModified}.`;
      },
    }, 'Rehearse restore');

    const exportBtn = el('button', {
      type: 'button',
      class: 'btn',
      onclick: async () => {
        const res = await callBrandedApi(
          api,
          `/api/v1/branded-services/${encodeURIComponent(overview.orgSlug)}/admin/export`,
          { method: 'GET' },
          recipientToken,
        );
        try {
          const blob = new Blob([JSON.stringify(res, null, 2)], { type: 'application/json' });
          const url = URL.createObjectURL(blob);
          const link = el('a', { href: url, download: `${overview.orgSlug}-export.json` });
          link.click();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
        } catch {
          // Non-browser test environments may not implement Blob URL downloads.
        }
        outputEl.textContent = `Export downloaded for ${res.orgSlug}, SHA-256 ${res.sha256.slice(0, 16)}, submissions=${res.submissions.length}.`;
      },
    }, 'Download organisation export');

    const retireBtn = el('button', {
      type: 'button',
      class: 'btn',
      onclick: async () => {
        const res = await callBrandedApi(
          api,
          `/api/v1/branded-services/${encodeURIComponent(overview.orgSlug)}/admin/rehearse/retirement`,
          { method: 'POST', body: { execute: false } },
          recipientToken,
        );
        outputEl.textContent = `Retirement rehearsal ready (executed=${res.executed}, export=${res.exportSha256.slice(0, 16)}, checks=${res.checklist.map((c) => `${c.step}:${c.status}`).join(', ')}).`;
      },
    }, 'Rehearse retirement');

    contentHost.append(
      el('section', { class: 'card stack', 'aria-label': 'Governance and self-service rehearsals' },
        el('h3', { class: 'flush' }, 'Governance, cost, and self-service rehearsals'),
        el('p', { class: 'sub flush' }, `${gov.notice} Operational estimate: ${gov.operationalCost.estimatedMonthlyHostingUsd ?? 'TBD'} ${gov.operationalCost.currency}/month, ${gov.operationalCost.estimatedAdminHoursPerMonth ?? 'TBD'} admin hours/month.`),
        el('p', { class: 'sub flush' }, `Unresolved commitments: ${(gov.unresolvedCommitments || []).join('; ') || 'None'}`),
        el('p', { class: 'sub flush' }, `Support scope (${supportView.orgSlug}): local authoring=${supportView.localAuthoringAvailable}, pending=${supportView.counts.pending}, audit entries=${supportView.recentAudit.length}.`),
        el('div', { class: 'row' }, newOwnerId, newOwnerName, transferBtn),
        tokenOutputHost,
        el('div', { class: 'row' }, restoreBtn, exportBtn, retireBtn),
        outputEl,
      ),
    );
  }

  orgSelect.addEventListener('change', () => {
    selectedSlug = orgSelect.value;
    refresh();
  });

  await refresh();
  return { refresh, element: root };
}

export function registerBrandedServices(opts = {}) {
  const { registry, registerView, viewDeps } = opts;
  if (typeof registerView === 'function') {
    registerView('branded-services', {
      title: 'Branded services',
      render: (main, params) => renderBrandedServicesView(main, params, typeof viewDeps === 'function' ? viewDeps() : {}),
    });
  }
  if (registry && typeof registry.register === 'function') {
    registry.register({
      id: 'manage-branded-services',
      title: 'Manage branded services',
      summary: 'Administer opt-in public brand subsets, submission intake, reviews, owner transfer, export, and retirement.',
      category: 'admin',
      icon: 'brandPages',
      aliases: ['branded services', 'ngo instance', 'public intake', 'owner transfer'],
      keywords: 'branded services public intake ngo open source flyer meetup export retire',
      requiresViews: ['branded-services'],
      destination: '#/branded-services',
      returnPath: '#/home',
      pinnable: false,
      readOnlyOnOpen: true,
    });
  }
}
