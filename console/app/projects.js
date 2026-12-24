/** Contractors, projects and sessions. */
import { projectTransferCard } from '../project-transfer.js';
import { announce, api, el, fmt, groupLabel, scrollIntoViewMotionSafe, toast, when } from './page.js';
import { armConfirmButton, dataTable, errSpan, field, headingWithTip, whenCell } from './table.js';
import { copyButton } from './users.js';
import { activityHeader } from './charts.js';
import { canAction, lollyHref, lollySessionHref, navIcon } from '../app.js';

// ── contractors (plans/02) ───────────────────────────────────────────────────
// Contractors are NOT accounts — they are expiring, single-tool guest-edit
// links. Mint one (mandatory, server-capped expiry), hand over the URL, and
// revoke live ones on the spot. Minting needs link.create-guest, which admins
// can delegate to a local group via the Grants view.
export async function viewContractors(main) {
  const [toolsResp, linksResp] = await Promise.all([
    api('/api/v1/policy/tools').catch(() => ({ tools: [] })),
    api('/api/v1/links?all=1').catch(() => ({ links: [] })),
  ]);
  const tools = toolsResp.tools ?? [];

  const listHost = el('div', { class: 'stack' });
  function guestLinkRow(l) {
    const rowErr = errSpan();
    const copy = copyButton(() => l.url, 'Copy');
    const revoke = l.status === 'live'
      ? armConfirmButton({ class: 'danger' }, 'Revoke', 'Really revoke?', async (disarm) => {
          rowErr.textContent = '';
          revoke.disabled = true;
          try { await api(`/api/v1/links/${l.id}/revoke`, { method: 'POST' }); refreshList(); }
          catch (e) { rowErr.textContent = e.message; revoke.disabled = false; disarm(); }
        })
      : null;
    return el('tr', {},
      el('td', { 'data-sort': l.target.toolId ?? '' }, l.target.toolId ?? '—', l.protected ? el('span', { class: 'chip', style: 'margin-left:8px', title: 'Opening this link needs the password you set' }, 'password') : null),
      el('td', {}, el('span', { class: `status ${l.status}` }, l.status)),
      whenCell(l.expiresAt),
      el('td', { class: 'mono', title: l.id }, l.id),
      el('td', {}, el('div', { class: 'lc-actions' }, copy, revoke), rowErr));
  }
  function renderList(links) {
    listHost.replaceChildren(el('div', { class: 'card' },
      el('h2', {}, 'Guest links'),
      links.length
        ? dataTable(['Tool', 'Status', { label: 'Expires', sort: 'date' }, { label: 'Id', w: '140px', sort: false }, { label: 'Actions', w: '1%', sort: false }], links.map(guestLinkRow), { sortable: true })
        : el('p', { class: 'empty' }, 'No guest links yet. Mint one above to give a contractor time-boxed access to a single tool.')));
  }
  async function refreshList() {
    try {
      const r = await api('/api/v1/links?all=1');
      renderList((r.links ?? []).filter((l) => l.kind === 'guest-edit'));
    } catch { /* keep the current list on a transient error */ }
  }

  // ── mint form ──
  const toolSel = el('select', { 'aria-label': 'Tool' }, ...tools.map((t) => el('option', { value: t.id }, t.name === t.id ? t.name : `${t.name} (${t.id})`)));
  const ttlInput = el('input', { type: 'number', min: '1', step: '1', required: 'true', value: '72', 'aria-label': 'Expires in hours' });
  const pwInput = el('input', { type: 'password', autocomplete: 'off', placeholder: 'optional password' });
  const err = errSpan();
  const result = el('div', { class: 'me-result' });

  const mintBtn = el('button', { class: 'primary', disabled: tools.length ? null : 'true' }, 'Mint guest link');
  const form = el('form', { class: 'card', onsubmit: async (e) => {
    e.preventDefault();
    err.textContent = '';
    result.replaceChildren();
    const ttlHours = Number(ttlInput.value);
    if (!Number.isFinite(ttlHours) || ttlHours < 1) { err.textContent = 'Enter an expiry of at least 1 hour.'; return; }
    if (!tools.length) { err.textContent = 'No tools are available to scope a guest link.'; return; }
    mintBtn.disabled = true;
    try {
      const r = await api('/api/v1/links', { method: 'POST', body: {
        kind: 'guest-edit', target: { toolId: toolSel.value }, ttlHours,
        ...(pwInput.value ? { password: pwInput.value } : {}),
      } });
      pwInput.value = '';
      // The server caps the ttl — the returned expiry is authoritative, so a
      // request beyond the cap is surfaced honestly rather than as-typed.
      const actualHours = Math.round((new Date(r.expiresAt).getTime() - Date.now()) / 3600000);
      const capped = actualHours < ttlHours - 1;
      const toolLabel = toolSel.selectedOptions?.[0]?.textContent || toolSel.value;
      const firstScreen = r.invitation?.firstScreen || `Guest invitation page, then a blank copy of ${toolLabel}.`;
      const recipientSummary = r.invitation?.recipientSummary || `Recipient opens a blank copy of ${toolLabel}; their changes stay on their device.`;
      const inviteMessage = r.invitation?.message || `Use ${toolLabel} as a guest. No account needed, and your changes stay on your device.\n${r.url}`;
      result.replaceChildren(el('div', { class: 'card mint-out' },
        el('div', { class: 'list-bar' },
          el('span', {}, el('span', { class: 'status live' }, 'guest link ready'),
            capped ? el('span', { class: 'muted' }, ` · capped to the deployment maximum (~${fmt(actualHours)}h)`) : null),
          el('div', { class: 'lc-actions' },
            copyButton(() => r.url, 'Copy link'),
            copyButton(() => inviteMessage, 'Copy message + link'))),
        el('p', { class: 'mono url-line' }, r.url),
        el('div', { class: 'mint-preview' },
          el('p', { class: 'sub flush' }, el('strong', {}, 'First screen: '), firstScreen),
          el('p', { class: 'sub flush' }, el('strong', {}, 'Where changes go: '), recipientSummary)),
        el('p', { class: 'sub flush' }, `Expires ${when(r.expiresAt)} · single tool: ${toolSel.value}`)));
      announce('Guest link minted');
      refreshList();
    } catch (e) { err.textContent = e.message; }
    mintBtn.disabled = false;
  } },
    headingWithTip('h2', 'Mint a guest link',
      'Contractors get a time-boxed, single-tool guest session, with no account. Expiry is required and capped by the deployment, and the new link shows its real expiry. Minting needs the link.create-guest permission, which an administrator can grant to a group from Grants.'),
    el('p', { class: 'sub' }, 'Recipient opens a blank copy of this tool; their changes stay on their device. To request changes to specific fields of an existing design, open that document in Lolly and use Share.'),
    tools.length
      ? el('div', { class: 'formrow' },
          field('Tool', toolSel),
          field('Expires in hours', ttlInput),
          field('Password (optional)', pwInput))
      : el('p', { class: 'empty' }, 'No tools found. Mount a brand pack with tools before minting a guest link.'),
    el('p', {}, mintBtn),
    err,
    result);

  const hdr = await activityHeader('Guest sessions admitted per day.', [
    { key: 'a', label: 'Guest sessions', match: ['guest.admit'] },
  ]);
  const guestLinks = (linksResp.links ?? []).filter((l) => l.kind === 'guest-edit');
  const mintComposer = el('details', { class: 'compose-section', open: guestLinks.length ? null : 'true' },
    el('summary', {}, el('span', { class: 'section-h' }, 'Mint a guest link')),
    form);
  main.replaceChildren(
    headingWithTip('h1', 'Contractors',
      'A guest link gives an outside collaborator one tool for a set time, with no account. Revoking a link ends its live session at once.'),
    listHost,
    mintComposer,
    ...(hdr ? [hdr] : []));
  renderList(guestLinks);
}

// ── projects + sessions (plans/08) ────────────────────────────────────────
/** private → a neutral chip; team → a 'team' chip plus the group list as quiet
 *  secondary text, so chip widths stay uniform down the column. */
function visibilityChip(v) {
  if (v === 'private' || !v) return el('span', { class: 'chip' }, 'private');
  const groups = Array.isArray(v.groups) ? v.groups : [];
  return el('span', { class: 'chip-side' },
    el('span', { class: 'chip' }, 'team'),
    groups.length ? el('span', { class: 'sec', title: groups.join(', ') }, groups.map(groupLabel).join(', ')) : null);
}

/** Render a value cell for a diff — undefined (unset) reads as a muted dash. */
function fmtVal(v) {
  if (v === undefined) return el('span', { class: 'muted' }, 'not set');
  if (v === null) return 'null';
  return typeof v === 'object' ? JSON.stringify(v) : String(v);
}

/** Parse a `field=value` per-line block into a set object (values stay strings —
 *  the console edits text inputs; matches the exact-input-id merge rule). */
function parsePairs(text) {
  const set = {};
  for (const line of String(text).split('\n')) {
    const t = line.trim();
    const eq = t.indexOf('=');
    if (eq > 0) set[t.slice(0, eq).trim()] = t.slice(eq + 1).trim();
  }
  return set;
}

// The Projects view renders either the list or a deep-linked project detail
// (`#/projects?project=<id>`), so browser Back from a Lolly session returns
// straight to the project the member opened it from.
export async function viewProjects(main, params) {
  const projectId = params?.get?.('project');
  if (projectId) {
    await renderProjectDetail(main, projectId);
    return;
  }
  await renderProjectList(main);
}

async function renderProjectList(main) {
  // The list route hides archived projects unless asked; the console is where
  // an archived project is found again, so it asks for everything.
  const { projects } = await api('/api/v1/projects?archived=1');
  const err = errSpan();
  const form = el('form', { class: 'card', onsubmit: async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const name = String(f.get('name') || '').trim();
    if (!name) { err.textContent = 'Name required.'; return; }
    const groupsRaw = String(f.get('groups') || '').trim();
    const visibility = groupsRaw
      ? { groups: groupsRaw.split(',').map((s) => s.trim()).filter(Boolean) }
      : 'private';
    err.textContent = '';
    try {
      await api('/api/v1/projects', { method: 'POST', body: { name, visibility } });
      await renderProjectList(main);
    } catch (ex) { err.textContent = ex.message; }
  } },
    el('div', { class: 'formrow' },
      field('Name', el('input', { name: 'name', required: 'true', maxlength: 200, placeholder: 'Summit 2026' })),
      field('Groups that can see it', el('input', { name: 'groups', placeholder: 'Empty keeps it private' }))),
    el('p', {}, el('button', { class: 'primary' }, 'Create project')),
    err);

  // Ownership transfer (plans/36 §1): the offboarding answer. Users load once,
  // on the first press; RBAC answers per row (owner or project.manage), so the
  // control renders for everyone and a refusal reads honestly.
  let userOptions = null;
  const transferCell = (p) => {
    const err = errSpan();
    const holder = el('div', { class: 'lc-actions' });
    const more = el('details', { class: 'row-more-actions' });
    const btn = el('button', { type: 'button', onclick: async () => {
      more.open = true;
      try {
        userOptions ??= (await api('/api/v1/users')).users;
      } catch (ex) { err.textContent = ex.message; return; }
      const sel = el('select', { 'aria-label': `New owner for ${p.name}` },
        ...userOptions.filter((u) => !u.disabled && u.id !== p.ownerId)
          .map((u) => el('option', { value: u.id }, u.name || u.email)));
      // Ownership transfer matches the other consequential actions in this
      // console: arm, then confirm. Cancel puts the row back the way it was.
      const save = armConfirmButton({ class: 'primary' }, 'Transfer', 'Really transfer?', async (disarm) => {
        err.textContent = '';
        save.disabled = true;
        try {
          await api(`/api/v1/projects/${encodeURIComponent(p.id)}`, { method: 'PATCH', body: { ownerId: sel.value } });
          toast(`${p.name} transferred to ${sel.selectedOptions[0]?.textContent ?? 'the new owner'}`);
          await renderProjectList(main);
        } catch (ex) { err.textContent = ex.message; save.disabled = false; disarm(); }
      });
      const cancel = el('button', { type: 'button', onclick: () => { err.textContent = ''; holder.replaceChildren(btn); } }, 'Cancel');
      holder.replaceChildren(sel, save, cancel);
    } }, 'Transfer');
    holder.append(btn);
    const detailHref = `#/projects?project=${encodeURIComponent(p.id)}`;
    more.append(
      el('summary', { class: 'btn btn-sm' }, 'Manage'),
      el('div', { class: 'row-more-panel' },
        el('a', { class: 'btn btn-sm', href: lollyHref(`/#/p?team=${encodeURIComponent(p.id)}`) }, 'Open in Lolly'),
        archiveControl(p, err),
        holder));
    return el('td', {}, el('div', { class: 'lc-actions' },
      el('a', { class: 'btn btn-sm', href: detailHref }, 'Open'),
      more), err);
  };

  // Archive and restore. Every other project list hides an archived project,
  // so this view is where one comes back. The server answers per row (owner or
  // project.manage), like Transfer. Archiving arms first; restoring does not,
  // since it only puts the project back in everyone's list.
  const archiveControl = (p, err) => {
    const patch = async (archived, btn, disarm) => {
      err.textContent = '';
      btn.disabled = true;
      try {
        await api(`/api/v1/projects/${encodeURIComponent(p.id)}`, { method: 'PATCH', body: { archived } });
        toast(archived ? `${p.name} archived` : `${p.name} restored`);
        await renderProjectList(main);
      } catch (ex) { err.textContent = ex.message; btn.disabled = false; disarm?.(); }
    };
    if (p.archivedAt) {
      const restore = el('button', { type: 'button', onclick: () => patch(false, restore) }, 'Restore');
      return restore;
    }
    const archive = armConfirmButton({}, 'Archive', 'Really archive?', (disarm) => patch(true, archive, disarm));
    return archive;
  };

  const rows = projects.map((p) => {
    const detailHref = `#/projects?project=${encodeURIComponent(p.id)}`;
    return el('tr', {},
      el('td', {}, el('a', { class: 'link-btn', href: detailHref }, p.name)),
      el('td', {}, visibilityChip(p.visibility)),
      el('td', { class: 'num' }, p.sessionCount),
      el('td', {}, when(p.updatedAt)),
      el('td', {}, p.archivedAt ? el('span', { class: 'status expired' }, 'archived') : el('span', { class: 'status live' }, 'active')),
      transferCell(p));
  });

  const hdr = await activityHeader('Session edits, conflicts and deletions per day.', [
    { key: 'a', label: 'Edits', match: ['session.create', 'session.update', 'sessions.bulk'] },
    { key: 'b', label: 'Conflicts', match: ['session.conflict'] },
    { key: 'c', label: 'Deletions', match: ['session.delete'] },
  ]);
  // The list leads. The create form folds under the heading's action, as Add
  // grant does on Permissions, and stands open while there is no project.
  const canCreate = canAction('project.create');
  const composer = canCreate
    ? el('details', { class: 'compose-section', hidden: projects.length ? '' : null, open: projects.length ? null : 'true' },
        el('summary', {}, el('span', { class: 'section-h' }, 'New project')), form)
    : null;
  const openComposer = canCreate
    ? el('button', { type: 'button', class: 'primary page-action', onclick: () => {
        composer.hidden = false; composer.open = true; scrollIntoViewMotionSafe(composer); form.elements.name.focus({ preventScroll: true });
      } }, navIcon('projects'), 'New project')
    : null;
  main.replaceChildren(
    el('div', { class: 'page-heading' },
      headingWithTip('h1', 'Projects', 'Folders of saved work, shared with groups or kept private.'),
      openComposer),
    ...(hdr ? [hdr] : []),
    el('div', { class: 'card stack' },
      projects.length
        ? dataTable(
            ['Project', 'Visibility', { label: 'Sessions', num: true }, 'Updated', 'State', ''],
            rows)
        : el('p', { class: 'empty' }, 'No projects yet.')),
    composer);
}

function sessionEditorLabel(s) {
  if (s.updatedByName) return s.updatedByName;
  const raw = String(s.updatedBy || '');
  if (raw.startsWith('svc_')) return 'Service token';
  return raw || 'Member';
}

export async function renderProjectDetail(main, projectId, projectName, projectRole) {
  const res = await api(`/api/v1/projects/${encodeURIComponent(projectId)}/sessions`);
  const sessions = res.sessions ?? [];
  const resolvedName = projectName ?? res.project?.name ?? projectId;
  const resolvedRole = projectRole ?? res.project?.myRole ?? null;
  const readOnly = resolvedRole === 'viewer';
  const toolIds = [...new Set(sessions.map((s) => s.toolId))].sort();

  const sessionsCard = el('div', { class: 'card' },
    el('h2', {}, 'Sessions'),
    sessions.length
      ? dataTable(
          ['Tool', 'Label', { label: 'Rev', num: true }, 'Updated by', 'Updated', { label: '', sort: false }],
          sessions.map((s) => {
            const href = lollySessionHref(s.id);
            const label = s.label || 'Untitled';
            const verb = readOnly ? 'View' : 'Open';
            const hint = readOnly ? `View rev ${s.rev} (read-only)` : `Open current (rev ${s.rev})`;
            return el('tr', {},
              el('td', {}, el('span', { class: 'chip' }, s.toolId)),
              el('td', {}, el('a', { class: 'link-btn', href, title: hint }, label)),
              el('td', { class: 'num' }, s.rev),
              el('td', {}, sessionEditorLabel(s)),
              el('td', {}, when(s.updatedAt)),
              el('td', {}, el('div', { class: 'lc-actions' },
                el('a', { class: `btn${readOnly ? '' : ' primary'} btn-sm`, href, title: hint, 'aria-label': `${verb} ${label} (rev ${s.rev})` }, verb))));
          }))
      : el('p', { class: 'empty' }, 'No sessions in this project yet.'));

  const multiEditDisclosure = el('details', { class: 'card compose-section project-disclosure' },
    el('summary', {}, el('span', { class: 'section-h' }, 'Multi-edit sessions')),
    toolIds.length
      ? multiEditPanel(main, projectId, resolvedName, toolIds)
      : el('p', { class: 'empty' }, 'Add sessions to this project to enable multi-edit.'));

  const transferDisclosure = el('details', { class: 'card compose-section project-disclosure' },
    el('summary', {}, el('span', { class: 'section-h' }, 'Move or inventory project')),
    projectTransferCard(projectId, { el, api, download: (value, filename) => {
      const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2) + '\n'], { type: 'application/json' }));
      const link = el('a', { href: url, download: filename });
      document.body.append(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } }));

  const detailHash = `#/projects?project=${encodeURIComponent(projectId)}`;
  main.replaceChildren(
    el('a', { class: 'back-link', href: '#/projects', onclick: (e) => {
      if (location.hash === detailHash) return;
      e.preventDefault(); renderProjectList(main);
    } }, '← Projects'),
    el('div', { class: 'page-heading' },
      el('h1', {}, resolvedName),
      el('a', { class: 'btn page-action', href: lollyHref(`/#/p?team=${encodeURIComponent(projectId)}`) }, 'Open project in Lolly')),
    el('p', { class: 'sub' }, readOnly
      ? 'Read-only access. View opens the latest saved revision in Lolly.'
      : 'Saved sessions in this project. Open resumes the current revision in Lolly.'),
    sessionsCard,
    multiEditDisclosure,
    transferDisclosure);
}

function multiEditPanel(main, projectId, projectName, toolIds) {
  const toolSel = el('select', { name: 'toolId' }, ...toolIds.map((t) => el('option', {}, t)));
  const pairsInput = el('textarea', { rows: 3, placeholder: 'title=Summit 2026\ndate=2026-12-25' });
  const err = errSpan();
  const result = el('div', { class: 'me-result' });

  const preview = el('button', { onclick: async () => {
    err.textContent = '';
    result.replaceChildren();
    const set = parsePairs(pairsInput.value);
    if (!pairsInput.value.trim()) { err.textContent = 'Add at least one line, for example title=Summit 2026.'; return; }
    if (!Object.keys(set).length) { err.textContent = 'No field=value pairs found. Each line needs a field name, an equals sign, then the value.'; return; }
    try {
      const dry = await api('/api/v1/sessions/bulk', { method: 'POST', body: { filter: { projectId, toolId: toolSel.value }, set, dryRun: true } });
      result.replaceChildren(renderDiff(main, projectId, projectName, toolSel.value, set, dry));
    } catch (ex) { err.textContent = ex.message; }
  } }, 'Preview');

  return el('div', { class: 'card stack' },
    headingWithTip('h2', 'Multi-edit',
      'Set inputs across every session of one tool. Preview the change, then apply. Each session keeps a revision.'),
    el('div', { class: 'formrow' },
      field('Tool', toolSel),
      field('Fields to set', pairsInput)),
    el('p', {}, preview),
    err,
    result);
}

/** The toast after a multi-edit apply. Two kinds of skip need different next
 *  steps: a session someone saved since the preview takes the change if you
 *  apply again now, but one a live collaboration room holds (`reason:
 *  'collab-active'`) is skipped again until that room closes. */
function bulkApplyMessage(out) {
  const skipped = out.skipped ?? [];
  if (!skipped.length) return `Applied ${out.applied} session${out.applied === 1 ? '' : 's'}`;
  const live = skipped.filter((s) => s.reason === 'collab-active').length;
  const edited = skipped.length - live;
  const parts = [];
  if (edited) parts.push(`${edited} with concurrent edits (apply again to retry)`);
  if (live) parts.push(`${live} open in a live collaboration room (apply again after ${live === 1 ? 'it closes' : 'they close'})`);
  return `Applied ${out.applied}; skipped ${parts.join(' and ')}`;
}

function renderDiff(main, projectId, projectName, toolId, set, dry) {
  if (!dry.matched) return el('p', { class: 'empty' }, `No “${toolId}” sessions match.`);
  const keys = Object.keys(set);
  const rows = dry.diffs.flatMap((d) => keys.map((k) => el('tr', {},
    el('td', {}, d.label ?? el('span', { class: 'mono' }, d.sessionId)),
    el('td', {}, k),
    el('td', {}, fmtVal(d.before[k])),
    el('td', { class: 'arrow' }, '→'),
    el('td', {}, fmtVal(d.after[k])))));
  const err = errSpan();

  const count = dry.matched;
  const label = () => `Apply to ${count} session${count === 1 ? '' : 's'}`;
  const applyBtn = armConfirmButton({ class: 'primary' }, label, 'Really apply?', async (disarm) => {
    err.textContent = '';
    applyBtn.disabled = true;
    try {
      const out = await api('/api/v1/sessions/bulk', { method: 'POST', body: { filter: { projectId, toolId }, set } });
      // The apply is per-session CAS server-side: a session edited since the
      // preview is skipped, not stomped. Say so, and how to pick it up.
      toast(bulkApplyMessage(out));
      await renderProjectDetail(main, projectId, projectName);
    } catch (ex) { err.textContent = ex.message; applyBtn.disabled = false; disarm(); }
  });

  return el('div', {},
    dataTable(['Session', 'Field', 'Before', { label: '', w: '1.5em' }, 'After'], rows),
    el('p', {}, applyBtn), err);
}
