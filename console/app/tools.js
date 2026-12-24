/** Tool rules and catalog providers. */
import { announce, api, el, fmt, scrollIntoViewMotionSafe, toast, when } from './page.js';
import { canAction, navIcon, route } from '../app.js';
import { armConfirmButton, dataTable, errSpan, field, headingWithTip } from './table.js';
import { activityHeader } from './charts.js';

// ── tool policy (plans/03 §4) ───────────────────────────────────────────────
// Governance for tools and their inputs: visibility, locking, presets, choice
// restriction. Gated on policy.edit — admins by default, brand teams via a
// group grant — so the brand team can steward inputs without the admin role.

export const showValue = (v) => v === undefined ? '' : typeof v === 'string' ? v : JSON.stringify(v);

/** One tool's governance summary row + expandable editor. */
// The tool's own small SVG tile icon (from its manifest, served in the tools
// index) — the same glyph the gallery shows — falling back to the tools nav
// glyph. Pack-authored, admin-only view; injected inline like the shell does.
function toolTileIcon(svg) {
  const span = el('span', { class: 'tool-tile-icon', 'aria-hidden': 'true' });
  if (typeof svg === 'string' && /^\s*<svg[\s>]/i.test(svg)) {
    span.innerHTML = svg;
    const s = span.querySelector('svg');
    if (s) { s.setAttribute('width', '22'); s.setAttribute('height', '22'); }
    return span;
  }
  span.append(navIcon('tools'));
  return span;
}

function toolPolicyRow(tool, expandHost) {
  const ov = tool.overlay;
  const governed = ov?.inputAccess ? Object.keys(ov.inputAccess).length : 0;
  const visibility = ov?.visibility?.groups?.length ? ov.visibility.groups.join(', ') : 'everyone';
  return el('tr', {},
    el('td', {}, toolTileIcon(tool.icon)),
    el('td', {}, el('div', {}, tool.name), el('div', { class: 'muted mono' }, tool.id)),
    el('td', {}, visibility),
    el('td', { class: 'num' }, governed ? String(governed) : '—'),
    el('td', {}, ov?.enforce?.watermark ?? el('span', { class: 'muted' }, 'no rule')),
    el('td', { class: 'num' }, ov ? `v${ov.version}` : el('span', { class: 'muted' }, 'ungoverned'),
      ov?.defaults && !Array.isArray(ov.defaults) && Object.keys(ov.defaults).length ? el('div', { class: 'muted' }, 'Old defaults, not applied') : null),
    el('td', {}, el('button', { onclick: () => renderToolPolicyEditor(tool, expandHost) }, 'Edit')));
}

export let activeToolPolicyEditor = null;
/** Other console files change this through here: an import is read-only. */
export function setActiveToolPolicyEditor(value) { return activeToolPolicyEditor = value; }
export let activeAccountInspector = null;
/** Other console files change this through here: an import is read-only. */
export function setActiveAccountInspector(value) { return activeAccountInspector = value; }
export let renderedRouteHash = '';
/** Other console files change this through here: an import is read-only. */
export function setRenderedRouteHash(value) { return renderedRouteHash = value; }

let _toolPolicyEditorFactory = null;
function renderToolPolicyEditor(tool, host) {
  const mount = (factory) => {
    activeToolPolicyEditor?.dispose();
    const close = () => { activeToolPolicyEditor?.dispose(); activeToolPolicyEditor = null; host.replaceChildren(); };
    activeToolPolicyEditor = factory(tool, { el, field, api, announce, chains: () => api('/api/v1/chains').then((reply) => reply.chains),
      onClose: close,
      onSaved: () => { close(); toast(`Policy saved for ${tool.name}`); void route(); },
    });
    host.replaceChildren(activeToolPolicyEditor.element);
    scrollIntoViewMotionSafe(host);
    const heading = host.querySelector('h2');
    if (heading) { heading.tabIndex = -1; heading.focus({ preventScroll: true }); }
  };
  const open = () => {
    const syncFactory = _toolPolicyEditorFactory || (typeof createToolPolicyEditor === 'function' ? createToolPolicyEditor : null);
    if (syncFactory) { mount(syncFactory); return; }
    import('../tool-policy-editor.js').then((mod) => {
      _toolPolicyEditorFactory = mod.createToolPolicyEditor;
      mount(_toolPolicyEditorFactory);
    }).catch((err) => {
      host.replaceChildren(el('p', { class: 'form-err', role: 'alert' }, err?.message || 'Could not load tool policy editor.'));
    });
  };
  if (activeToolPolicyEditor) activeToolPolicyEditor.requestDiscard(open);
  else open();
}

export async function viewTools(main) {
  const { tools } = await api('/api/v1/policy/tools');
  const expandHost = el('div', {});
  const hdr = await activityHeader('Tool policy (overlay) edits per day.', [
    { key: 'a', label: 'Policy edits', match: ['policy.overlay.edit'] },
  ]);
  main.append(
    headingWithTip('h1', 'Tools', 'Choose who sees each tool and which inputs they can change.'),
    ...(hdr ? [hdr] : []),
    el('div', { class: 'card' },
      el('h2', {}, 'Tools and their policies'),
      tools.length
        ? dataTable(
            [{ label: '', w: '1%' }, 'Tool', 'Visible to', { label: 'Governed inputs', num: true }, 'Watermark', { label: 'Policy', num: true }, { label: 'Actions', w: '1%' }],
            tools.map((t) => toolPolicyRow(t, expandHost)))
        : el('p', { class: 'empty' }, 'No tools found. Mount a brand pack with tools to govern them here.')),
    expandHost,
  );
}

// ── catalog providers (plans/17) ────────────────────────────────────────────
// Federated third-party sources. Credentials are write-only: the console sends
// a secret once and only ever renders the fingerprint that comes back.
function providerStatusChip(p) {
  if (!p.enabled) return el('span', { class: 'status expired' }, 'disabled');
  if (p.state.lastError) return el('span', { class: 'status revoked' }, 'error');
  return el('span', { class: 'status live' }, 'enabled');
}

export function providerRow(p, panels) {
  const guidedOAuth = p.kind === 'gdrive' && p.guidedSetupAvailable;
  const err = errSpan();
  const busy = (btn, fn, done) => async () => {
    err.textContent = '';
    btn.disabled = true;
    try { await fn(); if (done) toast(done); route(); } catch (e) { err.textContent = e.message; btn.disabled = false; }
  };
  const syncBtn = el('button', {}, 'Sync');
  syncBtn.onclick = busy(syncBtn, () => api(`/api/v1/catalog/providers/${p.id}/sync`, { method: 'POST' }), `Synced ${p.label}`);
  const toggleBtn = el('button', { class: p.enabled ? 'danger' : '' }, p.enabled ? 'Disable' : 'Enable');
  toggleBtn.onclick = busy(toggleBtn, () => api(`/api/v1/catalog/providers/${p.id}/${p.enabled ? 'disable' : 'enable'}`, { method: 'POST' }), p.enabled ? `Disabled ${p.label}` : `Enabled ${p.label}`);
  const keyBtn = el('button', { onclick: () => panels.showCredential(p) }, p.credential ? 'Replace key' : 'Set key');
  const tagsBtn = el('button', { onclick: () => panels.showTags(p) }, 'Tags');

  // Two-click arm/confirm delete, disabled-only server-side anyway.
  const delBtn = armConfirmButton({ class: 'danger' }, 'Delete', 'Really delete?', async (disarm) => {
    err.textContent = '';
    delBtn.disabled = true;
    try { await api(`/api/v1/catalog/providers/${p.id}`, { method: 'DELETE' }); toast(`Deleted ${p.label}`); route(); }
    catch (e) { err.textContent = e.message; delBtn.disabled = false; disarm(); }
  });

  const managed = p.managedBy === 'config';
  return el('tr', {},
    el('td', {}, el('div', {}, p.label, managed ? el('span', { class: 'muted' }, ' [config]') : null),
      el('div', { class: 'muted mono' }, p.id)),
    el('td', {}, p.kind),
    el('td', {}, providerStatusChip(p), p.state.lastError ? el('div', { class: 'muted', title: p.state.lastError }, el('span', { class: 'trunc' }, p.state.lastError)) : null),
    el('td', { class: 'num' }, fmt(p.state.assetCount)),
    el('td', {}, when(p.state.lastSyncAt)),
    el('td', { class: 'mono' }, p.credential ? p.credential.fingerprint : '—',
      // Expiry chip (plans/36 §2): the operator stated the vendor's schedule,
      // so the row says it before a failing sync has to.
      typeof p.credential?.expiresInDays === 'number' && p.credential.expiresInDays <= 14
        ? el('span', { class: 'chip', style: 'margin-left:6px' },
            p.credential.expiresInDays <= 0 ? 'cred EXPIRED' : `expires in ${p.credential.expiresInDays}d`)
        : null),
    el('td', {}, managed
      ? el('div', { class: 'lc-actions' }, el('span', { class: 'muted' }, 'via instance.json'),
          canAction('catalog.provider.manage') ? tagsBtn : null)
      : el('div', { class: 'lc-actions' },
          canAction('catalog.provider.manage') ? tagsBtn : null,
          canAction('catalog.provider.manage') ? syncBtn : null,
          guidedOAuth && canAction('catalog.provider.manage') ? el('button', { onclick: () => panels.showGuided(p) }, p.enabled ? 'Review setup' : 'Continue setup') : null,
          canAction('catalog.provider.credential') ? (guidedOAuth ? (p.enabled ? toggleBtn : null) : [keyBtn, toggleBtn]) : null,
          canAction('catalog.provider.manage') ? delBtn : null), err));
}

// The supported integrations, rendered as connect cards. `kind` is the exact
// provider kind the endpoints already accept; the copy + options hint are UI
// only. Mock is the dev source. (Was a single generic 'kind' dropdown.)
// Ordering + naming are deliberate: open and sovereign options lead, protocol
// names over vendor names (the drivers already speak the open protocol — the
// git driver is any git host, the s3 driver is any SigV4 store). Proprietary
// SaaS sources follow, plainly labelled.
// `unconfirmed` names what a driver still takes from the vendor's documentation and
// recorded fixtures, never from a live service. Remove it only when that kind's guide
// drops its "Not yet confirmed live" note; tests/provider-config-contract.test.ts holds
// the list to the maintainer runbooks.
export const PROVIDER_INTEGRATIONS = [
  { kind: 'git', name: 'Git repository', blurb: 'Sync design assets from any git host (Forgejo, Gitea, GitLab, Codeberg, GitHub) through a repository manifest.', options: '{"rawBase": "https://git.your-host.example/org/brand/raw/branch/main", "manifestPath": "lolly-catalog.json"}' },
  { kind: 's3', name: 'S3-compatible storage', blurb: 'A bucket from any S3-compatible object store: MinIO, Ceph, Garage, Mulga Spinifex S3 or a public cloud.', options: '{"bucket": "…", "prefix": "brand/", "endpoint": "https://s3.your-host.example", "region": "us-east-1"}' },
  { kind: 'webdav', name: 'WebDAV storage', unconfirmed: 'paths and property names', blurb: 'Any WebDAV server you run, such as Nextcloud, ownCloud or Apache mod_dav. Read-only.', options: '{"baseUrl": "https://cloud.your-host.example", "flavor": "nextcloud", "root": "Brand"}' },
  { kind: 'penpot', name: 'Penpot', unconfirmed: 'command and field names', blurb: 'Open, self-hostable design tool. The design system reads your DTCG tokens from Penpot, and boards import as catalog media.', options: '{"baseUrl": "https://design.your-host.example", "teamId": "…"}', mapping: '{"typeMap": {"tokens": "tokens", "board": "image"}, "defaultType": "image"}' },
  { kind: 'gdrive', name: 'Google Drive', blurb: 'Pull a shared Drive folder into the catalog.', options: '{"folderId": "…"}' },
  { kind: 'dropbox', name: 'Dropbox', blurb: 'Mirror a Dropbox folder of approved assets.', options: '{"path": "/Brand"}' },
  { kind: 'o365', name: 'Microsoft 365 / SharePoint', blurb: 'Read a SharePoint library or OneDrive path.', options: '{"driveId": "…", "itemPath": "Brand/Approved"}' },
  { kind: 'brandfolder', name: 'Brandfolder', blurb: 'Connect a Brandfolder DAM as a read-only source.', options: '{"brandfolderId": "…"}' },
  { kind: 'optimizely-cmp', name: 'Optimizely CMP', unconfirmed: 'endpoints and field names', blurb: 'Optimizely CMP web DAM. Read-only, with optional publishing of Lolly-made media back out.', options: '{"publish": true}' },
  { kind: 'imagerelay', name: 'Image Relay', unconfirmed: 'endpoints and field names', blurb: 'Image Relay DAM. Read-only, with the exit path (materialize → cut over) for off-boarding.', options: '{"folderId": "…", "recursive": true}' },
  { kind: 'canto', name: 'Canto', unconfirmed: 'endpoints and field names', blurb: 'Canto DAM. Read-only, with the exit path (materialize → cut over) for off-boarding.', options: '{"tenant": "acme", "approvedStates": ["approved"]}' },
  { kind: 'acquia-dam', name: 'Acquia DAM / Widen', unconfirmed: 'endpoints and field names', blurb: 'The Widen enterprise DAM. Read-only, with native release and expiry dates and approval.', options: '{"query": "…", "approvedStatuses": ["active"]}' },
  { kind: 'intelligencebank', name: 'IntelligenceBank', unconfirmed: 'endpoints and field names', blurb: 'IntelligenceBank over the v3 Graph API. Read-only, with the exit path for off-boarding.', options: '{"platformUrl": "https://acme.intelligencebank.com", "approvedStates": ["Approved"]}' },
  { kind: 'cloudinary', name: 'Cloudinary', unconfirmed: 'access, metadata and file fidelity', blurb: 'Read a shared media library by stable asset ID. Original downloads stay behind Work access checks.', options: '{"cloudName": "your-cloud", "assetFolder": "Brand/Approved", "region": "us"}' },
  { kind: 'orange-logic', name: 'Orange Logic', unconfirmed: 'fields, sign-in and storage hosts', blurb: 'Search an organisation DAM and use permitted renditions. Protected originals require a separate API.', options: '{"baseUrl": "https://dam.your-host.example", "query": "ParentFolderIdentifier:APPROVED", "formats": ["TR1", "WebHigh"]}' },
  { kind: 'mock', name: 'Mock (dev)', blurb: 'A synthetic in-memory source for local development.', options: '{}' },
];
