/** Brand pages and provider settings. */
import { createOAuthProviderSetup } from '../provider-oauth-setup.js';
import { createTagPanel } from '../catalog-tags.js';
import { createProviderSetup } from '../provider-setup.js';
import { api, el, fmt, fmtBytes, resolveDocHref, scrollIntoViewMotionSafe, toast } from './page.js';
import { relTime } from './approvals.js';
import { armConfirmButton, dataTable, errSpan, field, headingWithTip } from './table.js';
import { canAction, navIcon, route } from '../app.js';
import { PROVIDER_INTEGRATIONS, activeToolPolicyEditor, providerRow, setActiveToolPolicyEditor } from './tools.js';
import { activityHeader, tile } from './charts.js';

// ── Brand pages ─ one public address for a design system. The console lists what is
//    published and takes a page down. A folder is made elsewhere (Lolly, the CLI) and
//    arrives here finished, so this view has no editor and no publish form.
const BRAND_PAGE_STATE = {
  live: ['live', 'Live'], pending: ['review', 'Waiting for approval'], superseded: ['', 'Replaced'], unpublished: ['revoked', 'Unpublished'],
  rejected: ['revoked', 'Rejected'], withdrawn: ['', 'Withdrawn'], failed: ['revoked', 'Did not finish'], staged: ['review', 'Storing'], none: ['', 'Not published'],
};
const brandPageChip = (state) => {
  const [cls, label] = BRAND_PAGE_STATE[state] ?? ['', state];
  return el('span', { class: `status ${cls}`.trim() }, label);
};
export const newTabLink = (href, label, attrs = {}) => el('a', { href, target: '_blank', rel: 'noopener noreferrer', ...attrs }, label);

/** What to check on the owner's own account before relying on a source, or null. */
const providerUnconfirmed = (integration) => integration.unconfirmed
  ? el('p', { class: 'connect-unconfirmed' }, el('strong', {}, 'Check on your account first.'), ` Not yet confirmed live: ${integration.unconfirmed}. `,
      newTabLink(resolveDocHref('provider-tenant-check'), 'How to check', { 'aria-label': `How to check ${integration.name} on your account` }))
  : null;

function brandPageHistory(page) {
  const body = el('div', { class: 'bp-history' }, el('p', { class: 'muted' }, 'Loading…'));
  let loaded = false;
  const details = el('details', { class: 'bp-details', ontoggle: async () => {
    if (!details.open || loaded) return;
    loaded = true;
    try {
      const { revisions } = await api(`/api/v1/brand-pages/${encodeURIComponent(page.slug)}/revisions`);
      body.replaceChildren(...revisions.map((row) => el('div', { class: 'bp-revision' },
        el('div', { class: 'bp-revision-main' },
          el('strong', {}, `Revision ${row.n}`), brandPageChip(row.state),
          row.preview ? newTabLink(row.preview, 'Preview', { class: 'link-btn', 'aria-label': `Preview revision ${row.n} of ${page.name}` }) : el('span', { class: 'muted' }, 'Files removed')),
        el('div', { class: 'bp-revision-meta muted' },
          `${row.publishedByName ?? row.publishedBy} · ${relTime(row.createdAt)} · ${row.fileCount} files · ${fmtBytes(row.size)}`),
        el('div', { class: 'mono bp-digest' }, `SHA-256 ${row.digest}`))));
    } catch (e) { body.replaceChildren(el('p', { class: 'form-err', role: 'status' }, e.message)); loaded = false; }
  } }, el('summary', {}, 'History'), body);
  return details;
}

function brandPageCard(page) {
  const err = errSpan();
  const live = page.state === 'live';
  const preview = page.revision?.preview;
  const removeFiles = el('input', { type: 'checkbox', id: `bp-remove-${page.slug}` });
  const actions = el('div', { class: 'bp-actions' },
    live ? newTabLink(page.url, 'Open', { class: 'btn', 'aria-label': `Open the public page for ${page.name}` }) : null,
    preview ? newTabLink(preview, 'Preview', { class: 'btn', 'aria-label': `Preview ${page.name}` }) : null);
  const takeDown = live ? el('div', { class: 'bp-takedown' },
    el('label', { class: 'bp-remove', for: removeFiles.id }, removeFiles, 'Also remove its files'),
    armConfirmButton({ class: 'danger', 'aria-label': `Unpublish ${page.name}` }, 'Unpublish', 'Really unpublish?', async (disarm) => {
      err.textContent = '';
      try {
        await api(`/api/v1/brand-pages/${encodeURIComponent(page.slug)}/unpublish`, { method: 'POST', body: { removeFiles: removeFiles.checked } });
        toast(`Unpublished ${page.name}`);
        route();
      } catch (e) { err.textContent = e.message; disarm(); }
    })) : null;
  return el('div', { class: 'bp-card' },
    el('div', { class: page.logo ? 'bp-art' : 'bp-art bp-art-empty' }, page.logo ? el('img', { src: page.logo, alt: '', loading: 'lazy' }) : el('span', { class: 'muted' }, 'No logo')),
    el('div', { class: 'bp-body' },
      el('div', { class: 'bp-head' },
        el('h3', { class: 'flush' }, page.name),
        brandPageChip(page.state)),
      live ? el('p', { class: 'bp-url' }, newTabLink(page.url, page.url, { class: 'link-btn' })) : el('p', { class: 'mono' }, `/brand/${page.slug}/`),
      el('p', { class: 'muted' }, page.state === 'unpublished'
        ? `Unpublished ${relTime(page.unpublishedAt)}${page.unpublishedByName ? ` by ${page.unpublishedByName}` : ''}. Its address answers 410.`
        : page.revision ? `Revision ${page.revision.n} · ${page.revision.fileCount} files · ${fmtBytes(page.revision.size)} · ${relTime(page.revision.liveAt ?? page.revision.createdAt)}` : ''),
      page.pending && page.state === 'live' ? el('p', { class: 'muted' }, `Revision ${page.pending} is waiting for approval.`) : null,
      el('div', { class: 'bp-foot' }, actions, takeDown),
      err,
      brandPageHistory(page)));
}

export async function viewBrandPages(main) {
  let answer;
  try { answer = await api('/api/v1/brand-pages'); }
  catch (e) {
    if (e.status !== 404) throw e;
    main.append(el('h1', {}, 'Brand pages'), el('div', { class: 'card stack' },
      el('h2', { class: 'flush' }, 'Brand pages are off'),
      el('p', {}, 'A brand page puts one design system at a public address, for people and for agents.'),
      el('p', { class: 'sub' }, 'Turn this on with brandPages.enabled in the instance config. A published page is public even when this instance needs a sign-in.')));
    return;
  }
  const { pages, limits, approvalChain } = answer;
  main.append(el('h1', {}, 'Brand pages'), el('div', { class: 'card stack' },
    el('div', { class: 'list-bar' },
      headingWithTip('h2', 'Published pages', [
        'Each page is public, even when this instance needs a sign-in. Anyone can read its files and its read-only MCP endpoint.',
        ...(approvalChain ? ['A new revision goes live when its approval chain approves it.'] : []),
      ]),
      el('span', { class: 'muted' }, `${fmtBytes(limits.usedBytes) || '0 B'} of ${fmtBytes(limits.instanceBudgetBytes)} used`)),
    pages.length
      ? el('div', { class: 'bp-list' }, ...pages.map(brandPageCard))
      : el('p', { class: 'empty' }, 'No brand pages yet.'),
    el('details', { class: 'bp-details' },
      el('summary', {}, 'Publish a page'),
      el('p', {}, 'Make the folder in Lolly, then send it to this instance.'),
      el('pre', { class: 'mono bp-command' }, 'lolly system publish --out ./brand-page\nlw brand-pages publish ./brand-page'))));
}

export async function viewProviders(main, params = new URLSearchParams()) {
  const [{ providers }, setup] = await Promise.all([api('/api/v1/catalog/providers'), api('/api/v1/catalog/providers/setup')]);
  const panelHost = el('div', {});
  const openPanel = (render) => {
    const open = () => { activeToolPolicyEditor?.dispose(); setActiveToolPolicyEditor(null); render(); };
    if (activeToolPolicyEditor) activeToolPolicyEditor.requestDiscard(open); else open();
  };

  // Write-only credential panel: secret in, fingerprint + health out.
  const showCredential = (p) => openPanel(() => {
    const secretInput = el('input', { type: 'password', autocomplete: 'off', placeholder: 'API key / token' });
    // Operator-stated expiry (plans/36 §2) — the vendor's schedule, optional.
    const expiresInput = el('input', { type: 'date', 'aria-label': 'Credential expiry (optional)' });
    const status = errSpan();
    const saveBtn = el('button', { class: 'primary', onclick: async () => {
      if (!secretInput.value) { status.textContent = 'Enter the secret first.'; return; }
      status.textContent = '';
      saveBtn.disabled = true;
      try {
        const r = await api(`/api/v1/catalog/providers/${p.id}/credential`, { method: 'PUT', body: { secret: secretInput.value, ...(expiresInput.value ? { expiresAt: expiresInput.value } : {}) } });
        secretInput.value = '';
        status.textContent = `Stored (${r.fingerprint}). Health ok.`;
        setTimeout(route, 900);
      } catch (e) { status.textContent = e.message; saveBtn.disabled = false; }
    } }, 'Verify & store');
    panelHost.replaceChildren(el('div', { class: 'card stack' },
      el('div', { class: 'list-bar' },
        headingWithTip('h2', `Credential: ${p.label}`,
          'The key is verified against the provider and sealed at rest. Only its fingerprint is shown again. Replacing it runs the same check first.'),
        el('button', { onclick: () => panelHost.replaceChildren() }, 'Close')),
      el('div', { class: 'formrow' },
        field('Secret', secretInput),
        field('Expires (optional)', expiresInput)),
      el('p', {}, saveBtn),
      status));
    secretInput.focus();
    scrollIntoViewMotionSafe(panelHost);
  });
  const showGuided = (p, outcome) => openPanel(() => {
    const descriptor = setup.providers.find(provider => provider.kind === p.kind);
    if (!descriptor || descriptor.authKind !== 'oauth') return;
    const close = () => {
      activeToolPolicyEditor?.dispose(); setActiveToolPolicyEditor(null); panelHost.replaceChildren();
      history.replaceState(null, '', '#/providers'); void route();
    };
    setActiveToolPolicyEditor(createOAuthProviderSetup(descriptor, { el, field, api, existing: p.id ? p : undefined,
      oauth: setup.oauth, outcome, canStoreCredentials: canAction('catalog.provider.credential'), credentialStorageAvailable: setup.credentialStorageAvailable,
      onClose: close, onSaved: () => toast('Source synced and enabled'),
    }));
    panelHost.replaceChildren(activeToolPolicyEditor.element);
    scrollIntoViewMotionSafe(panelHost);
    panelHost.querySelector('h2').focus({ preventScroll: true });
  });
  // Hidden tags for one provider (plan 299): the same panel the Catalog view
  // opens for the whole instance, scoped to this provider's assets.
  const showTags = (p) => openPanel(() => {
    const panel = createTagPanel(`provider:${p.id}`, { el, field, api, toast, onClose: () => panelHost.replaceChildren() });
    panelHost.replaceChildren(panel.element);
    scrollIntoViewMotionSafe(panelHost);
    panel.focus();
    void panel.load();
  });
  const panels = { showCredential, showGuided, showTags };

  // Configure → test (dry-run preview, nothing persisted) → create, prefilled
  // for the integration the admin picked. This is exactly the old add-form logic
  // — the only change is the kind is fixed by the card, not chosen in a dropdown.
  const showConnect = (integration) => {
    if (setup.providers.find(provider => provider.kind === integration.kind)?.authKind === 'oauth') return showGuided(integration);
    openPanel(() => {
    const descriptor = setup.providers.find(provider => provider.kind === integration.kind);
    if (descriptor) {
      const close = () => { activeToolPolicyEditor?.dispose(); setActiveToolPolicyEditor(null); panelHost.replaceChildren(); void route(); };
      setActiveToolPolicyEditor(createProviderSetup(descriptor, { el, field, api,
        canStoreCredentials: canAction('catalog.provider.credential'), credentialStorageAvailable: setup.credentialStorageAvailable,
        onClose: close, onSaved: () => toast('Source synced and enabled'),
      }));
      panelHost.replaceChildren(activeToolPolicyEditor.element);
      scrollIntoViewMotionSafe(panelHost);
      panelHost.querySelector('h2').focus({ preventScroll: true });
      return;
    }
    const idInput = el('input', { placeholder: 'brand-dam (lowercase slug)' });
    const labelInput = el('input', { value: integration.name, placeholder: integration.name });
    const optionsInput = el('textarea', { rows: 2, placeholder: integration.options });
    // Mapping is how a source's native types land in the catalog (e.g. Penpot's
    // tokens → the `tokens` type). Prefilled from the card when it ships a default.
    const mappingInput = el('textarea', { rows: 2, placeholder: '{"defaultType": "image", "typeMap": {"Color": "palette"}}' });
    if (integration.mapping) mappingInput.value = integration.mapping;
    const exposureInput = el('textarea', { rows: 2, placeholder: '{"groups": ["design"], "requireApproved": true}' });
    const secretInput = el('input', { type: 'password', autocomplete: 'off', placeholder: integration.kind === 'mock' ? 'not required for mock' : 'secret (used for the test, not stored)' });
    const addErr = errSpan();
    const testResult = el('div', {});
    const parseJson = (input, name) => {
      if (!input.value.trim()) return {};
      try { return JSON.parse(input.value); } catch { throw new Error(`${name} is not valid JSON`); }
    };
    const bodyOf = () => ({
      kind: integration.kind, label: labelInput.value || idInput.value,
      options: parseJson(optionsInput, 'Options'), mapping: parseJson(mappingInput, 'Mapping'), exposure: parseJson(exposureInput, 'Exposure'),
    });
    const testBtn = el('button', { onclick: async () => {
      addErr.textContent = '';
      testResult.replaceChildren();
      testBtn.disabled = true;
      try {
        const r = await api('/api/v1/catalog/providers/preview', { method: 'POST', body: { ...bodyOf(), secret: secretInput.value || undefined } });
        // A tenant that answers the health check but fails the listing is a
        // FAILURE here, not "connection ok with an empty sample": sampleError
        // carries the driver's own live-verify message, and dropping it is the
        // one thing this dry run exists to prevent. skipped/notes ride along
        // for the same reason - a source that maps 0 of 100 must say so.
        const fail = !r.health.ok || r.sampleError;
        const detail = r.health.ok ? r.sampleError : (r.health.detail ?? '');
        const notes = [
          ...(r.excludedByExposure ? [`${r.excludedByExposure} asset(s) excluded by the exposure slice`] : []),
          ...(r.skipped ? [`${r.skipped} record(s) skipped - the driver could not map them`] : []),
          ...(r.notes ?? []),
        ];
        testResult.replaceChildren(fail
          ? el('div', {},
              el('p', {}, el('span', { class: 'status revoked' }, 'failed'), ` ${detail ?? ''}`),
              ...notes.map((n) => el('p', { class: 'muted' }, n)))
          : el('div', {},
              el('p', {}, el('span', { class: 'status live' }, 'connection ok'), ` Sample of ${r.sample.length} mapped asset${r.sample.length === 1 ? '' : 's'}:`),
              el('ul', {}, ...r.sample.map((s) => el('li', {}, `${s.name} `, el('span', { class: 'muted' }, `(${s.type}${s.tags?.length ? ` · ${s.tags.join(', ')}` : ''})`)))),
              ...notes.map((n) => el('p', { class: 'muted' }, n))));
      } catch (e) { addErr.textContent = e.message; }
      testBtn.disabled = false;
    } }, 'Test connection');
    const createBtn = el('button', { class: 'primary', onclick: async () => {
      addErr.textContent = '';
      createBtn.disabled = true;
      try {
        await api('/api/v1/catalog/providers', { method: 'POST', body: { id: idInput.value.trim(), ...bodyOf() } });
        route();
      } catch (e) { addErr.textContent = e.message; createBtn.disabled = false; }
    } }, 'Create source');

    panelHost.replaceChildren(el('div', { class: 'card stack' },
      el('div', { class: 'list-bar' },
        headingWithTip('h2', `Connect ${integration.name}`,
          'Test the connection first. The test checks the key and previews how assets will map, and saves nothing. A new source starts disabled: set a key on its row, then enable.'),
        el('button', { onclick: () => panelHost.replaceChildren() }, 'Close')),
      providerUnconfirmed(integration),
      el('div', { class: 'formrow' },
        field('Id', idInput),
        field('Label', labelInput)),
      el('div', { class: 'formrow' },
        field('Options (JSON)', optionsInput),
        field(integration.kind === 'mock' ? 'Secret (optional)' : 'Secret for test', secretInput)),
      el('details', { class: 'compose-section' },
        el('summary', {}, el('span', { class: 'section-h' }, 'Advanced mapping & exposure (JSON)')),
        el('div', { class: 'formrow' },
          field('Mapping (JSON)', mappingInput),
          field('Exposure (JSON)', exposureInput))),
      el('p', {}, testBtn, ' ', createBtn),
      addErr,
      testResult));
    idInput.focus();
    scrollIntoViewMotionSafe(panelHost);
    });
  };

  const connectGrid = el('div', { class: 'grid connect-grid' },
    ...PROVIDER_INTEGRATIONS.map((intg) => el('div', { class: 'card connect-card' },
      el('div', { class: 'connect-card-body' },
        el('div', { class: 'connect-name' }, intg.name),
        el('div', { class: 'connect-kind mono' }, intg.kind),
        el('p', { class: 'connect-blurb' }, intg.blurb),
        providerUnconfirmed(intg)),
      canAction('catalog.provider.manage') ? el('button', { onclick: () => showConnect(intg) }, setup.providers.some(provider => provider.kind === intg.kind) ? 'Guided connection' : 'Connect') : null)));

  // Search-and-import (plans/30 §3.1): live-search the enabled sources and import a
  // single result into the catalog as an instance-owned snapshot. The curation gate —
  // experimentation stays upstream (e.g. in Penpot), only picked assets land here.
  const searchImportPanel = () => {
    const qInput = el('input', { placeholder: 'Search connected sources' });
    const out = el('div', {});
    const status = errSpan();
    const run = async () => {
      const q = qInput.value.trim();
      if (!q) return;
      status.textContent = '';
      out.replaceChildren(el('p', { class: 'sub' }, 'Searching…'));
      try {
        const r = await api(`/api/v1/catalog/search?q=${encodeURIComponent(q)}&limit=30`);
        const rows = (r.results ?? []).filter((a) => a.provider);
        if (!rows.length) {
          out.replaceChildren(el('p', { class: 'muted' }, 'No importable source results.'));
        } else {
          out.replaceChildren(el('ul', { class: 'stack flush' }, ...rows.map((a) => {
            const remoteId = a.id.slice(`ext/${a.provider}/`.length);
            const importBtn = el('button', { onclick: async () => {
              importBtn.disabled = true; status.textContent = '';
              try {
                const res = await api(`/api/v1/catalog/providers/${a.provider}/import`, { method: 'POST', body: { remoteId } });
                importBtn.replaceWith(el('span', { class: 'status live' }, `imported → ${res.imported.id}`));
              } catch (e) { importBtn.disabled = false; status.textContent = e.message; }
            } }, 'Import');
            return el('li', { class: 'list-bar' },
              el('span', {}, `${a.name} `, el('span', { class: 'muted mono' }, `${a.type} · ${a.provider}`)),
              importBtn);
          })));
        }
        if (r.providersUnavailable?.length) status.textContent = `Some sources didn’t respond: ${r.providersUnavailable.join(', ')}`;
      } catch (e) { out.replaceChildren(); status.textContent = e.message; }
    };
    qInput.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') run(); });
    return el('div', { class: 'card stack' },
      headingWithTip('h2', 'Search & import', 'Search connected sources and import a result into the catalog as a copy this instance owns.'),
      el('div', { class: 'form-inline' }, field('Query', qInput), el('button', { class: 'primary', onclick: run }, 'Search')),
      out, status);
  };

  const enabled = providers.filter((p) => p.enabled).length;
  const errored = providers.filter((p) => p.state?.lastError).length;
  const assets = providers.reduce((a, p) => a + (p.state?.assetCount ?? 0), 0);
  const hdr = await activityHeader('Provider configuration changes and sync runs per day.', [
    { key: 'a', label: 'Config changes', match: ['catalog.provider.create', 'catalog.provider.update', 'catalog.provider.delete', 'catalog.provider.enable', 'catalog.provider.disable', 'catalog.provider.credential'] },
    { key: 'b', label: 'Syncs', match: ['catalog.provider.sync', 'catalog.provider.preview'] },
  ]);
  const connections = el('details', { class: 'card provider-connect', open: providers.length ? null : 'true' },
    el('summary', {}, 'Connect an asset source'), connectGrid);
  const connectAction = canAction('catalog.provider.manage') ? el('button', { class: 'primary page-action', type: 'button', onclick: () => {
    connections.open = true; scrollIntoViewMotionSafe(connections); connections.querySelector('button')?.focus();
  } }, navIcon('providers'), 'Connect a source') : null;
  main.append(...[
    el('div', { class: 'page-heading' },
      headingWithTip('h1', 'Asset sources', 'Connect asset libraries and manage what your workspace can use.'),
      connectAction),
    ...(hdr ? [hdr] : []),
    providers.length
      ? el('div', { class: 'grid tiles' },
          tile('Sources', fmt(providers.length)),
          tile('Enabled', fmt(enabled)),
          tile('Errored', fmt(errored)),
          tile('Assets synced', fmt(assets)))
      : null,
    panelHost,
    el('div', { class: 'card stack' },
      el('h2', {}, 'Configured sources'),
      providers.length
        ? dataTable(
            ['Provider', 'Kind', { label: 'Status', sort: false }, { label: 'Assets', num: true }, { label: 'Last sync', sort: false }, { label: 'Credential', sort: false }, { label: 'Actions', w: '300px', sort: false }],
            providers.map((p) => providerRow(p, panels)), { sortable: true })
        : el('p', { class: 'empty' }, 'No sources connected yet. Connect an asset source below to make its approved assets available in Lolly.')),
    connections,
    el('details', { class: 'card provider-search' }, el('summary', {}, 'Search connected sources & import'), searchImportPanel()),
  ].filter(node => node !== null));
  const resumed = providers.find(provider => provider.id === params.get('setup'));
  if (resumed?.kind === 'gdrive' && resumed.guidedSetupAvailable && canAction('catalog.provider.manage')) showGuided(resumed, params.get('oauth'));
  else if (params.has('oauth')) panelHost.replaceChildren(el('p', { role: 'status' }, 'Provider consent was not completed. Sign in as the connecting owner and continue setup from the saved source row.'));
}
