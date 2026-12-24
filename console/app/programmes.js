/** Partner programmes. */
import { incidentReturn } from '../team-audit.js';
import { api, el, fmtBytes, sectionTabs, toast } from './page.js';
import { armConfirmButton, dataTable, errSpan, field, headingWithTip, nextFieldSeq, numCell } from './table.js';
import { route, session } from '../app.js';
import { endPartnershipCard, partnershipState, programmeTokens, programmeUsage } from './agent-tokens.js';
import { copyButton } from './users.js';

// ── partner programmes (plans/82 M1) ───────────────────────────────────────
// Each programme is the admin's own name for a kind of partner. Its people see
// only what it includes: the tools ticked here (tool.use grants for its group),
// the collections ticked here (its group in each collection's groups), and the
// design system's tokens, fonts and palettes. Nothing shared with everyone
// reaches them. People join through the programme's group, in People or with
// an invitation.
const slugOf = (name) => name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);

export async function viewProgrammes(main, params) {
  if (params?.has('returnTo') && incidentReturn(params)) main.append(el('a', { href: incidentReturn(params) }, 'Return to incident'));
  const [{ programmes }, toolsResp, collectionsResp] = await Promise.all([
    api('/api/v1/programmes'),
    api('/api/v1/policy/tools').catch(() => ({ tools: [] })),
    api('/api/v1/catalog/collections').catch(() => ({ collections: [] })),
  ]);
  const tools = (toolsResp.tools ?? []).map((t) => ({ id: t.id, name: t.name || t.id }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const collections = collectionsResp.collections ?? [];
  const editing = params?.get?.('id');

  const card = (p) => {
    const err = errSpan();
    const del = armConfirmButton({ class: 'danger' }, 'Delete', 'Really delete?', async (disarm) => {
      err.textContent = '';
      del.disabled = true;
      try { await api(`/api/v1/programmes/${encodeURIComponent(p.id)}`, { method: 'DELETE' }); toast(`Deleted ${p.name}`); route(); }
      catch (e) { err.textContent = e.message; del.disabled = false; disarm(); }
    });
    return el('div', { class: 'card stack programme-card' },
      el('div', { class: 'programme-head' },
        el('h2', { class: 'flush' }, p.name),
        el('span', { class: 'muted mono' }, p.group)),
      p.description ? el('p', { class: 'sub flush' }, p.description) : null,
      el('p', { class: 'flush' },
        `${p.members.length} ${p.members.length === 1 ? 'person' : 'people'} · ${p.tools.length} tool${p.tools.length === 1 ? '' : 's'} · ${p.collections.length} collection${p.collections.length === 1 ? '' : 's'}`),
      el('p', { class: 'flush programme-actions' },
        el('a', { class: 'btn primary', href: `#/programmes?id=${encodeURIComponent(p.id)}` }, 'Choose what they get'),
        ' ',
        el('a', { class: 'btn', href: `#/preview?groups=${encodeURIComponent(p.group)}` }, 'See what they get'),
        ' ', del),
      err);
  };

  if (editing) {
    const p = programmes.find((x) => x.id === editing);
    if (!p) { main.append(el('h1', {}, 'Partner programmes'), el('p', {}, 'No such programme. ', el('a', { href: '#/programmes' }, 'Back to programmes'))); return; }
    const companyId = params?.get?.('company');
    if (companyId) {
      const content = el('div', { class: 'stack' });
      main.append(content);
      await companyPage(p, companyId, content);
      return;
    }
    const groupsResp = await api('/api/v1/groups').catch(() => ({ groups: [] }));
    main.append(programmeEditor(p, tools, collections, groupsResp.groups ?? []));
    return;
  }

  // New programme: a name, with the id taken from it.
  const nameInput = el('input', { placeholder: 'Resellers, EMEA', 'aria-label': 'Programme name' });
  const descInput = el('input', { placeholder: 'Optional: who this programme is for', 'aria-label': 'Description' });
  const createErr = errSpan();
  const createForm = el('form', { class: 'card stack', onsubmit: async (e) => {
    e.preventDefault();
    createErr.textContent = '';
    const name = nameInput.value.trim();
    const id = slugOf(name);
    if (!id) { createErr.textContent = 'Name the programme.'; nameInput.focus(); return; }
    if (programmes.some((x) => x.id === id)) { createErr.textContent = `A programme called ${name} already exists.`; return; }
    try {
      await api(`/api/v1/programmes/${id}`, { method: 'PUT', body: { name, ...(descInput.value.trim() ? { description: descInput.value.trim() } : {}) } });
      toast(`Created ${name}`);
      location.hash = `#/programmes?id=${encodeURIComponent(id)}`;
    } catch (err) { createErr.textContent = err.message; }
  } },
    el('h2', {}, 'New programme'),
    el('div', { class: 'grant-fields' }, field('Name', nameInput), field('Description', descInput)),
    el('p', {}, el('button', { class: 'primary' }, 'Create programme')),
    createErr);

  const createComposer = el('details', { class: 'compose-section', open: programmes.length ? null : 'true' },
    el('summary', {}, el('span', { class: 'section-h' }, 'New programme')),
    createForm);

  main.append(
    headingWithTip('h1', 'Partner programmes',
      'Name each kind of partner and choose what its people get. They see only what their programmes include, plus your design system’s tokens, fonts and palettes.'),
    programmes.length ? el('div', { class: 'stack' }, ...programmes.map(card)) : el('p', { class: 'empty' }, 'No programmes yet.'),
    createComposer,
  );
}

function programmeEditor(p, tools, collections, groups = []) {
  const nameInput = el('input', { value: p.name, 'aria-label': 'Programme name' });
  const descInput = el('input', { value: p.description ?? '', 'aria-label': 'Description' });
  // The internal team that owns the programme: when a partnership ends, its
  // people's projects move here, read-only, by default.
  const internal = groups.map((g) => g.name).filter((g) => !g.startsWith('programme-') && !g.startsWith('company-') && g !== 'partner');
  const teamSel = el('select', { 'aria-label': 'Owning team' },
    el('option', { value: '' }, 'No owning team yet'),
    ...[...new Set([...internal, ...(p.team ? [p.team] : [])])].sort().map((g) => el('option', { value: g, ...(g === p.team ? { selected: 'selected' } : {}) }, g)));
  const chosenTools = new Set(p.tools);
  const chosenCollections = new Set(p.collections.map((c) => c.id));
  const toolFilter = el('input', { type: 'search', placeholder: 'Find a tool', 'aria-label': 'Find a tool' });
  const toolList = el('div', { class: 'chk-list programme-tools' });
  const toolCount = el('span', { class: 'muted' });
  const renderTools = () => {
    const q = toolFilter.value.trim().toLowerCase();
    toolCount.textContent = `${chosenTools.size} chosen`;
    toolList.replaceChildren(...tools.filter((t) => !q || t.name.toLowerCase().includes(q) || t.id.includes(q)).map((t) => {
      const cb = el('input', { type: 'checkbox', ...(chosenTools.has(t.id) ? { checked: 'checked' } : {}) });
      cb.addEventListener('change', () => { if (cb.checked) chosenTools.add(t.id); else chosenTools.delete(t.id); toolCount.textContent = `${chosenTools.size} chosen`; });
      return el('label', { class: 'chk' }, cb, el('span', {}, t.name), el('span', { class: 'muted mono' }, ` ${t.id}`));
    }));
  };
  toolFilter.addEventListener('input', renderTools);
  renderTools();
  const collectionList = collections.length
    ? el('div', { class: 'chk-list' }, ...collections.map((c) => {
        const cb = el('input', { type: 'checkbox', ...(chosenCollections.has(c.id) ? { checked: 'checked' } : {}) });
        cb.addEventListener('change', () => { if (cb.checked) chosenCollections.add(c.id); else chosenCollections.delete(c.id); });
        return el('label', { class: 'chk' }, cb, el('span', {}, c.name), el('span', { class: 'muted' }, ` ${c.members.length} asset${c.members.length === 1 ? '' : 's'}`));
      }))
    : el('p', { class: 'muted' }, 'No collections yet. Make one in Catalog, then come back to include it.');
  const err = errSpan();
  const save = el('button', { class: 'primary' }, 'Save');
  const form = el('form', { class: 'stack', onsubmit: async (e) => {
    e.preventDefault();
    err.textContent = '';
    save.disabled = true;
    try {
      await api(`/api/v1/programmes/${encodeURIComponent(p.id)}`, { method: 'PUT', body: {
        name: nameInput.value.trim(), ...(descInput.value.trim() ? { description: descInput.value.trim() } : {}),
        team: teamSel.value || null, tools: [...chosenTools], collections: [...chosenCollections],
      } });
      toast(`Saved ${nameInput.value.trim()}`);
      location.hash = '#/programmes';
    } catch (ex) { err.textContent = ex.message; save.disabled = false; }
  } },
    el('div', { class: 'card stack' },
      el('div', { class: 'grant-fields' }, field('Name', nameInput), field('Description', descInput)),
      field('Owning team', teamSel,
        'The team inside your organisation that runs this programme. When a partnership ends, its people’s projects move to this team, read-only.')),
    el('div', { class: 'card stack' },
      headingWithTip('h2', ['Tools ', toolCount], 'The tools this programme’s people can open. Every other tool is absent for them.'),
      toolFilter, toolList),
    el('div', { class: 'card stack' },
      headingWithTip('h2', 'Collections', 'The assets in a ticked collection reach this programme, even ones your own people need a group to see.'),
      collectionList),
    el('p', {}, save, ' ', el('a', { class: 'btn', href: `#/preview?groups=${encodeURIComponent(p.group)}` }, 'See what they get'), ' ', el('a', { class: 'btn', href: '#/programmes' }, 'Back')),
    err);
  const templatesHost = el('div', { class: 'stack' }, el('p', { class: 'muted' }, 'Loading templates…'));
  void programmeTemplates(p, templatesHost);
  const peopleHost = el('div', { class: 'stack' }, el('p', { class: 'muted' }, 'Loading people…'));
  void programmePeople(p, peopleHost);
  const licencesHost = el('div', { class: 'stack' }, el('p', { class: 'muted' }, 'Loading licences…'));
  void programmeLicences(p, licencesHost);
  // A scheduled end with Change and Cancel, or the ended notice with Reopen (plans/82 M5).
  const stateHost = el('div', { class: 'stack' });
  void partnershipState(p, stateHost, { reload: () => route() });
  // Partners' agents: their tokens and what they did (plans/82 M7).
  const tokensHost = el('div', { class: 'stack' }, el('p', { class: 'muted' }, 'Loading tokens…'));
  void api(`/api/v1/programmes/${encodeURIComponent(p.id)}/people`).then((r) => r.companies ?? []).catch(() => [])
    .then((companies) => programmeTokens(p, tokensHost, { companies }));
  const usageHost = el('div', { class: 'stack' }, el('p', { class: 'muted' }, 'Loading what agents did…'));
  void programmeUsage(p, usageHost);
  const programmeTabs = sectionTabs('Programme detail', [
    { id: 'setup', label: 'Overview & setup', content: el('div', { class: 'stack' }, form, templatesHost) },
    { id: 'participants', label: 'Participants', content: peopleHost },
    { id: 'licences', label: 'Licences', content: licencesHost },
    { id: 'outputs', label: 'Outputs & credentials', content: el('div', { class: 'stack' }, tokensHost, usageHost) },
  ]);
  return el('div', {},
    headingWithTip('h1', p.name, `Choose what people in ${p.name} get.`),
    stateHost,
    programmeTabs.element);
}

// Licences (plans/82 M4): what reaches the programme by the licence each file
// records. The admin reads the report, marks the folders that are the
// workspace's own and chooses, file by file, to share a held file anyway.
// Every count, limit and line here comes from the report route, which reads
// the constants the server enforces.
async function programmeLicences(p, host) {
  let r;
  try { r = await api(`/api/v1/programmes/${encodeURIComponent(p.id)}/rights-report`); }
  catch (e) { host.replaceChildren(el('div', { class: 'card stack' }, el('h2', {}, 'Licences'), el('p', { class: 'form-err' }, e.message))); return; }
  const reload = () => programmeLicences(p, host);
  const canMark = (session?.console?.actions ?? []).includes('catalog.edit');
  const day = (iso) => new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' });
  const files = (n) => `${n} ${n === 1 ? 'file' : 'files'}`;
  const gate = r.mode?.mode === 'gate';
  const t = r.totals;
  const summary = gate
    ? `${t.held} of ${files(t.assets)} held back from ${p.name}.`
    : `${t.held} of ${files(t.assets)} would be held back from ${p.name} once the gate is on.`;
  const companies = new Map();
  for (const c of r.choices ?? []) if (c.company) companies.set(c.company.id, c.company.name);
  let companyList = [];
  try { companyList = (await api(`/api/v1/programmes/${encodeURIComponent(p.id)}/people`)).companies ?? []; } catch { /* the programme itself is still an audience */ }

  const markForm = (row) => {
    const holder = el('input', { value: '', placeholder: 'Your organisation', 'aria-label': 'Holder' });
    const terms = el('textarea', { rows: '3', maxlength: String(r.limits.markTerms), 'aria-label': 'Terms' });
    const note = el('input', { maxlength: String(r.limits.markNote), placeholder: 'Shot by our photo team', 'aria-label': 'Note' });
    const sentence = el('p', { class: 'sub flush' });
    const err = errSpan();
    let defaults = null;
    const describe = () => { sentence.textContent = `Recorded as ${holder.value.trim() || defaults?.holder || 'your organisation'}'s own statement by you, today. Lolly does not check ownership.`; };
    holder.addEventListener('input', describe);
    api('/api/v1/catalog/rights/marks').then((m) => {
      defaults = m.defaults;
      holder.value = m.defaults.holder;
      terms.value = m.defaults.terms;
      describe();
    }).catch((ex) => { err.textContent = ex.message; });
    describe();
    const save = armConfirmButton({ class: 'primary' }, 'Record the mark', 'Record it as your own statement?', async (disarm) => {
      err.textContent = '';
      try {
        await api('/api/v1/catalog/rights/marks', { method: 'PUT', body: { scope: row.markScope, holder: holder.value.trim(), terms: terms.value.trim(), ...(note.value.trim() ? { note: note.value.trim() } : {}) } });
        toast(`Marked ${row.label} as your own`); reload();
      } catch (ex) { err.textContent = ex.message; disarm(); }
    });
    return el('details', { class: 'tbl' }, el('summary', {}, 'These are ours'),
      el('div', { class: 'stack' }, field('Holder', holder), field('Terms', terms), field('Note (optional)', note), sentence, el('p', {}, save), err));
  };

  const markLine = (row) => {
    const m = row.mark;
    const err = errSpan();
    const added = m.covered.atStatement !== undefined && m.covered.now > m.covered.atStatement ? ` ${m.covered.now - m.covered.atStatement} added since the mark.` : '';
    const withdraw = canMark ? armConfirmButton({ class: 'danger' }, 'Withdraw mark', 'Withdraw the mark?', async (disarm) => {
      try { await api(`/api/v1/catalog/rights/marks?${new URLSearchParams({ scope: m.scope })}`, { method: 'DELETE' }); toast('Mark withdrawn'); reload(); }
      catch (ex) { err.textContent = ex.message; disarm(); }
    }) : null;
    return el('div', { class: 'stack' }, el('p', { class: 'sub flush' }, `${m.statement} Covers ${files(m.covered.now)} with no licence record of their own.${added}`), withdraw ? el('p', {}, withdraw) : null, err);
  };

  const heldList = (row) => {
    if (!row.heldFiles.length) return null;
    const ticks = new Map();
    const audience = el('select', { 'aria-label': 'For' }, el('option', { value: '' }, `Everyone in ${p.name}`),
      ...companyList.map((c) => el('option', { value: c.id }, c.name)));
    const note = el('input', { maxlength: String(r.limits.choiceNote), placeholder: 'The photographer agreed by email, ref 2026-114', 'aria-label': 'Note' });
    const err = errSpan();
    const count = () => [...ticks.values()].filter((cb) => cb.checked).length;
    const share = armConfirmButton({}, () => `Share anyway (${count()})`, 'Send these held files to this audience?', async (disarm) => {
      const assetIds = [...ticks].filter(([, cb]) => cb.checked).map(([id]) => id);
      if (!assetIds.length) { err.textContent = 'Tick the files to share.'; disarm(); return; }
      try {
        await api(`/api/v1/programmes/${encodeURIComponent(p.id)}/rights/choices`, { method: 'PUT', body: { assetIds, ...(audience.value ? { company: audience.value } : {}), ...(note.value.trim() ? { note: note.value.trim() } : {}) } });
        toast(`Shared ${files(assetIds.length)} anyway`); reload();
      } catch (ex) { err.textContent = ex.message; disarm(); }
    });
    const rows = row.heldFiles.map((f) => {
      const cb = el('input', { type: 'checkbox', 'aria-label': `Choose ${f.name}` });
      cb.addEventListener('change', () => { share.textContent = `Share anyway (${count()})`; });
      ticks.set(f.id, cb);
      const why = [f.licence || 'Licence not recorded', f.conditions?.length ? `Conditions recorded, not yet interpreted: ${f.conditions.join(', ')}` : f.detail ?? f.reason].filter(Boolean).join(' · ');
      return el('tr', {}, el('td', {}, cb), el('td', {}, f.name, f.needsChoosing ? el('div', { class: 'muted' }, 'Needs choosing again: the file or its licence changed') : null), el('td', {}, why));
    });
    return el('details', { class: 'tbl' }, el('summary', {}, `Held files (${row.heldFiles.length}${row.heldMore ? ` of ${row.heldFiles.length + row.heldMore}` : ''})`),
      el('div', { class: 'stack' },
        dataTable([{ label: '', sort: false, w: '1%' }, 'File', 'Licence'], rows, { filter: false, paginate: false, csv: false }),
        row.heldMore ? el('p', { class: 'muted' }, `The report lists ${r.limits.heldFilesListedPerSource} held files per source; ${row.heldMore} more are counted above.`) : null,
        el('div', { class: 'grant-fields' }, field('For', audience), field('Note (optional)', note)),
        el('p', { class: 'sub flush' }, 'A choice names each file and is remembered against its licence record and version. A new version or a changed record needs a new choice. Partners see the file, never the choice.'),
        el('p', {}, share), err));
  };

  const sourceRow = (row) => el('tr', {},
    el('td', {}, el('strong', {}, row.label)),
    numCell(row.assets),
    // One block per cell, so each line stacks in the phone's card layout too.
    el('td', {}, el('div', {}, ...row.travel.byLicence.map((l) => el('div', {}, `${l.count} ${l.licence}`)), row.exempt ? el('div', { class: 'muted' }, `${row.exempt} exempt`) : null,
      row.sharedAnyway ? el('div', {}, `${row.sharedAnyway} shared anyway`) : null)),
    el('td', {}, el('div', {}, ...row.held.byReason.map((h) => el('div', {}, `${h.label[0].toUpperCase()}${h.label.slice(1)}: ${h.count}`)), heldList(row))),
    el('td', {}, row.mark ? markLine(row) : row.markScope && canMark && row.held.count ? markForm(row) : null));

  const choiceRow = (c) => {
    const err = errSpan();
    const q = new URLSearchParams({ assetId: c.assetId, ...(c.company ? { company: c.company.id } : {}) });
    const withdraw = armConfirmButton({ class: 'danger' }, 'Withdraw', 'Withdraw the choice?', async (disarm) => {
      try { await api(`/api/v1/programmes/${encodeURIComponent(p.id)}/rights/choices?${q}`, { method: 'DELETE' }); toast('Choice withdrawn'); reload(); }
      catch (ex) { err.textContent = ex.message; disarm(); }
    });
    const standing = { live: 'In force', 'needs-choosing': 'Needs choosing again', 'not-needed': 'Not needed now: the file travels', gone: 'The file is no longer in the feed' }[c.standing] ?? c.standing;
    return el('tr', {}, el('td', {}, c.name), el('td', {}, c.licence || 'Licence not recorded'), el('td', {}, c.company ? c.company.name : `Everyone in ${p.name}`),
      el('td', {}, el('div', {}, `${c.chosenBy.name}, ${c.chosenOn ?? day(c.chosenAt)}`, c.note ? el('div', { class: 'muted' }, c.note) : null)), el('td', {}, standing), el('td', {}, withdraw, err));
  };

  const L = r.limits;
  const limits = el('details', { class: 'tbl' }, el('summary', {}, 'Limits'),
    el('ul', {},
      el('li', {}, `The report lists up to ${L.heldFilesListedPerSource} held files per source and ${L.linksListed} links.`),
      el('li', {}, `Share anyway takes up to ${L.choicesPerRequest} files at once, with a note of up to ${L.choiceNote} characters.`),
      el('li', {}, `A mark's holder takes up to ${L.markHolder} characters, its terms ${L.markTerms} and its note ${L.markNote}.`),
      el('li', {}, `A licence record takes up to ${L.licenceDeclaration} characters, its credit ${L.licenceAttribution}.`),
      L.collectionZipBytes ? el('li', {}, `A collection holds up to ${L.collectionMembers} files and its ZIP up to ${Math.round(L.collectionZipBytes / 1024 ** 3)} GB.`) : null));

  host.replaceChildren(el('div', { class: 'card stack' },
    headingWithTip('h2', 'Licences',
      `What reaches people in ${p.name}, file by file, by the licence each file records. Your design system, published templates and brand skills always reach them.`),
    el('p', {}, el('strong', {}, r.mode?.line ?? '')),
    el('p', {}, summary),
    el('p', { class: 'muted' }, `Shared anyway: ${t.sharedAnyway}. Needs choosing again: ${t.needsChoosing}. Marks in force: ${r.inForce?.marks ?? 0}. Choices in force: ${r.inForce?.choices ?? 0}.`),
    r.sources.length
      ? dataTable(['Source', { label: 'Files', num: true }, 'Travel', 'Held back', { label: '', sort: false }], r.sources.map(sourceRow), { filter: false, paginate: false })
      : el('p', { class: 'muted' }, 'Nothing reaches this programme yet.'),
    // Held pack files by id prefix: a mark is offered only where it can act
    // (files that record no licence). What clears the other files follows the
    // lines that name them, ahead of the mark, so it is not read as part of it.
    r.prefixes?.length ? el('h3', {}, 'Pack files held back, by id prefix') : null,
    ...(r.prefixes ?? []).map((pr) => el('div', { class: 'stack' },
      ...pr.sentences.map((line) => el('p', { class: 'flush' }, line)),
      pr.clearedBy ? el('p', { class: 'sub flush' }, pr.clearedBy) : null,
      pr.markScope && canMark ? markForm({ markScope: pr.markScope, label: pr.prefix }) : null)),
    r.choices?.length ? el('h3', {}, `Shared anyway (${r.choices.length})`) : null,
    r.choices?.length ? dataTable(['File', 'Licence', 'For', 'Chosen by', 'Status', { label: '', sort: false }], r.choices.map(choiceRow), { filter: false, paginate: false }) : null,
    // Published templates that start with files one of the programme's
    // audiences will not receive (W-M4-8): the API and lw say so too.
    r.templates?.length ? el('h3', {}, `Templates that start with files an audience will not receive (${r.templates.length})`) : null,
    r.templates?.length ? el('p', { class: 'sub flush' }, gate
      ? 'A render from one of these is refused for that audience until the file reaches them.'
      : 'Once the gate is on, a render from one of these is refused for that audience until the file reaches them.') : null,
    r.templates?.length ? dataTable(['Template', 'Audience', 'Files they will not receive'], r.templates.flatMap((t) => t.audiences.map((a) => el('tr', {},
      el('td', {}, t.name), el('td', {}, a.name),
      el('td', {}, el('div', {}, ...a.files.map((f) => el('div', {}, `${f.name}: ${f.why === 'licence' ? f.reason ?? 'held back by its licence' : 'not shared with them'}`))))))),
    { filter: false, paginate: false }) : null,
    r.links.count ? el('h3', {}, `Links made by your people that would lose files (${r.links.count})`) : null,
    r.links.count ? el('p', { class: 'sub flush' }, gate ? 'These links leave the held files out now.' : 'Once the gate is on, these links leave the held files out unless their maker chose to include them.') : null,
    r.links.count ? dataTable(['Link', 'Made by', { label: 'Loses', num: true }], r.links.links.map((l) => el('tr', {}, el('td', {}, l.target.name), el('td', {}, l.createdBy.name), el('td', { class: 'num' }, `${l.held} of ${l.files}`))), { filter: false, paginate: false }) : null,
    limits));
}

// A partner company's page (plans/82 M3): its logos and details, set up once by
// the brand team for every piece its people and agents make. Each save is a
// revision; logos are checked as they are dropped, and both surface previews
// are drawn whatever the checks say, because seeing the mark on the brand's
// surfaces is the check a person actually makes.
async function companyPage(p, companyId, main) {
  const base = `/api/v1/programmes/${encodeURIComponent(p.id)}/companies/${encodeURIComponent(companyId)}/profile`;
  let view, people, chains, kitView;
  try {
    [view, people, chains, kitView] = await Promise.all([
      api(base),
      api(`/api/v1/programmes/${encodeURIComponent(p.id)}/people`).catch(() => ({ people: [] })),
      api('/api/v1/chains').then((r) => r.chains ?? []).catch(() => []),
      readCompanyKit(base.replace(/\/profile$/, '/kit')).catch((e) => ({ error: e.message })),
    ]);
  } catch (e) { main.append(el('h1', {}, 'Company'), el('p', { class: 'form-err' }, e.message), el('p', {}, el('a', { href: `#/programmes?id=${encodeURIComponent(p.id)}` }, `Back to ${p.name}`))); return; }
  const reload = () => { main.replaceChildren(); void companyPage(p, companyId, main); };
  const day = (iso) => new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  const company = view.company;
  const prof = view.profile ?? {};
  // The limits the server enforces, from its own constants (plans/82 M3).
  const limits = view.limits;
  const kb = (bytes) => bytes >= 1024 * 1024 ? `${Math.round(bytes / (1024 * 1024))} MB` : `${Math.round(bytes / 1024)} KB`;
  const revisionLine = () => view.revision ? `Revision ${view.revision}${view.updatedAt ? `, saved ${day(view.updatedAt)}` : ''}` : 'Nothing saved yet';

  // Details.
  const input = (value, attrs = {}) => el('input', { value: value ?? '', ...attrs });
  const max = (n) => (n ? { maxlength: String(n) } : {});
  const nameIn = input(company.name, { 'aria-label': 'Company name', ...max(limits?.fields.name) });
  const websiteIn = input(prof.website, { type: 'url', placeholder: 'https://northwind.example', 'aria-label': 'Website', ...max(limits?.fields.website) });
  const contactNameIn = input(prof.contact?.name, { placeholder: 'Rita Ortiz', 'aria-label': 'Contact name', ...max(limits?.fields.contactName) });
  const contactEmailIn = input(prof.contact?.email, { type: 'email', placeholder: 'rita@northwind.example', 'aria-label': 'Contact email', ...max(limits?.fields.email) });
  const contactPhoneIn = input(prof.contact?.phone, { type: 'tel', placeholder: '+49 30 1234 567', 'aria-label': 'Contact phone', ...max(limits?.fields.phone) });
  const addressIn = el('textarea', { rows: '4', 'aria-label': 'Address', placeholder: 'Unter den Linden 1\n10117 Berlin', ...max(limits?.fields.address) });
  addressIn.value = prof.address ?? '';
  const currencyIn = input(prof.currency, { maxlength: '3', placeholder: 'EUR', 'aria-label': 'Currency', class: 'company-currency' });
  const taxIn = input(prof.taxNote, { placeholder: 'Prices exclude VAT', 'aria-label': 'Tax note', ...max(limits?.fields.taxNote) });
  const detailsErr = errSpan();
  const saveDetails = el('button', { class: 'primary' }, 'Save details');
  // Every revision is kept: an exported file cites one, and it reads back here.
  const historyHost = el('details', { class: 'company-history' },
    el('summary', {}, limits?.history === 'all' ? 'Revision history: every revision is kept' : 'Revision history'));
  historyHost.addEventListener('toggle', async () => {
    if (!historyHost.open || historyHost.dataset.loaded) return;
    historyHost.dataset.loaded = '1';
    try {
      const { revisions } = await api(`${base}/history`);
      historyHost.append(revisions.length
        ? dataTable(['Revision', 'Saved', 'What changed'], revisions.map((r) => el('tr', {},
          el('td', { class: 'num' }, String(r.revision)), el('td', {}, day(r.updatedAt)), el('td', {}, r.fields.join(', ') || 'Nothing')), { sortable: false }))
        : el('p', { class: 'muted' }, 'Nothing saved yet.'));
    } catch (e) { historyHost.append(el('p', { class: 'form-err' }, e.message)); }
  });
  const detailsCard = el('form', { class: 'card stack company-details', onsubmit: async (e) => {
    e.preventDefault(); detailsErr.textContent = ''; saveDetails.disabled = true;
    try {
      const out = await api(base, { method: 'PUT', body: {
        revision: view.revision, name: nameIn.value.trim(), website: websiteIn.value.trim() || null,
        contact: { name: contactNameIn.value.trim() || null, email: contactEmailIn.value.trim() || null, phone: contactPhoneIn.value.trim() || null },
        address: addressIn.value.trim() || null, currency: currencyIn.value.trim().toUpperCase() || null, taxNote: taxIn.value.trim() || null,
      } });
      toast(out.revision === view.revision ? 'Nothing changed' : `Saved revision ${out.revision}`);
      reload();
    } catch (ex) { detailsErr.textContent = ex.message; saveDetails.disabled = false; }
  } },
    headingWithTip('h2', 'Details', 'What a piece can print for this company. A template takes only the details you bind to its inputs.'),
    el('div', { class: 'grant-fields' }, field('Company name', nameIn), field('Website', websiteIn)),
    el('div', { class: 'grant-fields' }, field('Contact name', contactNameIn), field('Contact email', contactEmailIn), field('Contact phone', contactPhoneIn)),
    el('div', { class: 'grant-fields' }, field(limits ? `Address (up to ${limits.fields.addressLines} lines)` : 'Address', addressIn),
      el('div', { class: 'stack' }, field('Currency (ISO code)', currencyIn), field(limits ? `Tax note (up to ${limits.fields.taxNote} characters)` : 'Tax note', taxIn))),
    el('p', { class: 'programme-actions' }, saveDetails, el('span', { class: 'muted company-revision' }, revisionLine())),
    historyHost,
    detailsErr);

  // Logos: one slot per surface, each previewed on both of the brand's surfaces.
  const surfaces = view.surfaces ?? { light: '#ffffff', dark: '#000000', source: 'default' };
  const swatch = (url, side) => el('figure', { class: 'company-swatch-figure' },
    el('div', { class: `company-swatch is-${side}`, style: `background:${side === 'light' ? surfaces.light : surfaces.dark}` },
      url ? el('img', { src: url, alt: `${company.name} logo on the ${side} surface` }) : el('span', { class: 'company-swatch-empty' }, 'No logo')),
    el('figcaption', { class: 'company-swatch-label' }, side === 'light' ? 'Light surface' : 'Dark surface'));
  const slot = (surface, title, help) => {
    const stored = view.logos?.[surface];
    const host = el('div', { class: 'stack company-logo-slot' });
    const err = errSpan();
    const accept = (limits?.logo.types ?? ['image/svg+xml', 'image/png']).flatMap((t) => [t, `.${t.split('/')[1].split('+')[0]}`]).join(',');
    const fileIn = el('input', { type: 'file', accept, class: 'sr-only', 'aria-label': `Choose the ${title.toLowerCase()} file` });
    const previews = el('div', { class: 'company-swatches' }, swatch(null, 'light'), swatch(null, 'dark'));
    const findings = el('div', { class: 'stack company-findings' });
    const actions = el('p', { class: 'programme-actions' });
    const showStored = async () => {
      findings.replaceChildren(); actions.replaceChildren();
      if (!stored) { previews.replaceChildren(swatch(null, 'light'), swatch(null, 'dark')); return; }
      try {
        const res = await fetch(`${base}/logo?surface=${surface}`, { credentials: 'same-origin' });
        if (!res.ok) throw new Error(res.statusText);
        const url = URL.createObjectURL(await res.blob());
        previews.replaceChildren(swatch(url, 'light'), swatch(url, 'dark'));
      } catch { previews.replaceChildren(el('p', { class: 'muted' }, 'The stored logo could not be shown.')); }
      const remove = armConfirmButton({ class: 'danger' }, 'Remove', 'Really remove?', async (disarm) => {
        err.textContent = '';
        try { await api(`${base}/logo?surface=${surface}`, { method: 'DELETE' }); toast(`Removed the ${title.toLowerCase()}`); reload(); }
        catch (ex) { err.textContent = ex.message; disarm(); }
      });
      actions.replaceChildren(el('span', { class: 'muted' }, `${stored.format.toUpperCase()}${stored.width && stored.height ? `, ${stored.width} × ${stored.height}` : ''}, version ${stored.version}`), ' ', remove);
    };
    const check = async (file) => {
      err.textContent = ''; findings.replaceChildren(); actions.replaceChildren();
      const send = async (dry) => {
        const res = await fetch(`${base}/logo?surface=${surface}${dry ? '&dryRun=1' : ''}`, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': file.type || 'application/octet-stream' }, body: file });
        const out = await res.json().catch(() => null);
        if (!res.ok) throw new Error(out?.error?.message ?? res.statusText);
        return out;
      };
      let out;
      try { out = await send(true); } catch (ex) { err.textContent = ex.message; fileIn.value = ''; return; }
      const url = URL.createObjectURL(file);
      previews.replaceChildren(swatch(url, 'light'), swatch(url, 'dark'));
      findings.replaceChildren(...(out.warnings.length
        ? out.warnings.map((w) => el('p', { class: 'policy-warning' }, w.message))
        : [el('p', { class: 'sub flush' }, 'No problems found. Check how it looks on both surfaces.')]));
      const use = el('button', { class: 'primary', onclick: async () => {
        use.disabled = true;
        try { const done = await send(false); toast(`Saved the ${title.toLowerCase()}, revision ${done.profile.revision}`); reload(); }
        catch (ex) { err.textContent = ex.message; use.disabled = false; }
      } }, out.warnings.length ? 'Use this logo anyway' : 'Use this logo');
      actions.replaceChildren(use, ' ', el('button', { onclick: () => { fileIn.value = ''; void showStored(); } }, 'Cancel'));
    };
    fileIn.addEventListener('change', () => { const f = fileIn.files?.[0]; if (f) void check(f); });
    const drop = el('label', { class: 'verify-drop company-drop' }, fileIn,
      el('span', {}, stored ? 'Drop a new SVG or PNG to replace it, or choose a file' : 'Drop an SVG or PNG here, or choose a file'));
    drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('is-drag'); });
    drop.addEventListener('dragleave', () => drop.classList.remove('is-drag'));
    drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('is-drag'); const f = e.dataTransfer?.files?.[0]; if (f) void check(f); });
    host.append(headingWithTip('h3', title, help), previews, findings, drop, actions, err);
    void showStored();
    return host;
  };
  const logosCard = el('div', { class: 'card stack' },
    headingWithTip('h2', 'Logos', [
      limits
        ? `SVG up to ${kb(limits.logo.svgMaxBytes)}, or PNG up to ${kb(limits.logo.pngMaxBytes)} and at least ${limits.logo.pngMinLongSide} pixels on its long side. Ink below ${limits.logo.minContrast}:1 on the surface a logo is for is flagged, never refused.`
        : 'SVG or PNG.',
      surfaces.source === 'default' ? 'Your design system names no surface colours, so the previews use white and black.' : 'The previews use your design system’s light and dark surfaces.',
    ]),
    el('div', { class: 'company-logos' },
      slot('light', 'Logo for light surfaces', 'Used on light backgrounds, and in light mode wherever a template takes the logo by mode.'),
      slot('dark', 'Logo for dark surfaces', 'Used on dark backgrounds, and in dark mode.'),
      slot('mark', 'Mark (optional)', 'A square mark for badges and small spaces.')));

  // Who else may edit, and whether their changes wait. Both off by default.
  const inCompany = (people.people ?? []).filter((x) => x.company?.id === companyId);
  const editors = new Set((view.settings?.editors ?? []).map((x) => x.id));
  const contactsOn = el('input', { type: 'checkbox', ...(editors.size ? { checked: 'checked' } : {}) });
  const editorList = el('div', { class: 'chk-list' }, ...(inCompany.length ? inCompany.map((x) => {
    const cb = el('input', { type: 'checkbox', ...(editors.has(x.id) ? { checked: 'checked' } : {}) });
    cb.addEventListener('change', () => { if (cb.checked) editors.add(x.id); else editors.delete(x.id); });
    return el('label', { class: 'chk' }, cb, el('span', {}, x.name), el('span', { class: 'muted' }, ` ${x.email}`));
  }) : [el('p', { class: 'muted' }, `Nobody from ${company.name} has signed in yet.`)]));
  const approvalOn = el('input', { type: 'checkbox', ...(view.settings?.approvalChain ? { checked: 'checked' } : {}) });
  const chainSel = el('select', { 'aria-label': 'Approval chain' }, ...chains.map((c) => el('option', { value: c.id, ...(c.id === view.settings?.approvalChain ? { selected: 'selected' } : {}) }, c.name || c.id)));
  const editorsHost = el('div', { class: 'stack' }, editorList);
  const chainHost = el('div', {}, chains.length ? field('Approval chain', chainSel) : el('p', { class: 'muted' }, 'No approval chains yet. Make one in Approvals first.'));
  const syncSwitches = () => { editorsHost.hidden = !contactsOn.checked; chainHost.hidden = !approvalOn.checked; };
  contactsOn.addEventListener('change', syncSwitches); approvalOn.addEventListener('change', syncSwitches);
  syncSwitches();
  const settingsErr = errSpan();
  const onOff = (on) => el('span', { class: `status ${on ? 'live' : 'expired'}` }, on ? 'On' : 'Off');
  const savedContacts = (view.settings?.editors ?? []).length > 0;
  const savedApproval = !!view.settings?.approvalChain;
  const contactsCard = el('div', { class: 'card stack' },
    headingWithTip('h2', 'Contacts who may edit',
      `Off by default: your team keeps ${company.name}’s details. A contact edits the same details from their home, with the same checks.${limits ? ` Up to ${limits.editors} contacts.` : ''}`),
    el('label', { class: 'chk' }, contactsOn, el('span', {}, `People at ${company.name} may edit these details`), ' ', onOff(savedContacts)),
    editorsHost,
    el('label', { class: 'chk' }, approvalOn, el('span', {}, 'Changes by contacts need approval'), ' ', onOff(savedApproval)),
    chainHost,
    view.pending ? el('p', { class: 'policy-warning' }, 'A contact’s change is waiting for approval. ', el('a', { href: '#/approvals' }, 'Open approvals')) : null,
    el('p', {}, el('button', { onclick: async () => {
      settingsErr.textContent = '';
      try {
        await api(`${base}/settings`, { method: 'PUT', body: { editors: contactsOn.checked ? [...editors] : [], approvalChain: approvalOn.checked && chainSel.value ? chainSel.value : null } });
        toast('Saved who may edit'); reload();
      } catch (ex) { settingsErr.textContent = ex.message; }
    } }, 'Save')),
    settingsErr);

  // Its scheduled end or ended notice, and its own End card (plans/82 M5).
  const record = (people.companies ?? []).find((c) => c.id === companyId) ?? company;
  const stateHost = el('div', { class: 'stack' });
  void partnershipState(p, stateHost, { company: { ...record, name: company.name }, reload });
  const endCard = record.endedAt ? null : endPartnershipCard(p, { company: { id: companyId, name: company.name }, reload });
  // This company's agent tokens (plans/82 M7).
  const tokensHost = el('div', { class: 'stack' }, el('p', { class: 'muted' }, 'Loading tokens…'));
  void programmeTokens(p, tokensHost, { company: { id: companyId, name: company.name } });
  const kitCard = companyKitCard(base.replace(/\/profile$/, '/kit'), company, kitView, view.settings, chains);
  const companyTabs = sectionTabs('Company detail', [
    { id: 'overview', label: 'Overview & identity', content: el('div', { class: 'stack' }, detailsCard, contactsCard) },
    { id: 'brand', label: 'Catalog & brand', content: el('div', { class: 'stack' }, logosCard, kitCard) },
    { id: 'governance', label: 'Governance & quotas', content: el('div', { class: 'stack' }, tokensHost, ...(endCard ? [endCard] : [])) },
  ]);
  main.append(
    el('p', { class: 'muted flush' }, el('a', { href: `#/programmes?id=${encodeURIComponent(p.id)}` }, p.name), ' / Companies'),
    headingWithTip('h1', company.name,
      `Set up once: these logos and details are on every piece ${company.name}’s people and agents make from a template that takes them.`),
    stateHost,
    el('p', { class: 'programme-actions' },
      el('a', { class: 'btn', href: `#/preview?groups=${encodeURIComponent(`programme-${p.id},company-${companyId}`)}` }, 'See what they get'),
      el('a', { class: 'btn', href: `#/programmes?id=${encodeURIComponent(p.id)}` }, 'Back')),
    companyTabs.element);
}

async function readCompanyKit(base) {
  try { return await api(base); }
  catch (e) {
    if (e.status === 404 && e.code === 'NOT_FOUND' && e.body?.limits) return { kit: null, limits: e.body.limits };
    throw e;
  }
}

// Partner kits (plans/82 M8): imports are proposals until a person saves.
const KIT_SURFACE_LABELS = { light: 'Logo for light surfaces', dark: 'Logo for dark surfaces', mark: 'Mark' };
function companyKitCard(base, company, data, settings = {}, chains = []) {
  const card = el('div', { class: 'card stack company-kit' });
  let proposal = null, warnings = [], busy = false;
  const err = errSpan();
  const run = async (action) => {
    if (busy) return;
    busy = true; err.textContent = '';
    const controls = [...card.querySelectorAll('input, select, button')].map((node) => [node, node.disabled]);
    for (const [node] of controls) node.disabled = true;
    try { await action(); }
    catch (e) { err.textContent = e.message; }
    finally {
      for (const [node, disabled] of controls) if (card.contains(node)) node.disabled = disabled;
      busy = false;
    }
  };
  const render = () => {
    if (data.error) {
      card.replaceChildren(
        el('h2', {}, 'Partner kit'),
        el('p', { class: 'form-err' }, data.error),
        el('button', { onclick: () => run(async () => { data = await readCompanyKit(base); render(); }) }, 'Try again'),
        err,
      );
      return;
    }
    const limits = data.limits;
    card.replaceChildren(
      headingWithTip('h2', 'Partner kit', [
        'The partner’s logos, colours and placement rules, offered to the company’s people and checked in Design.',
        `Up to ${limits.maxColours} colours, ${fmtBytes(limits.maxBytes)}, logos pinned by version.`,
        `The company’s people see “Partner kit: ${company.name} · revision ${data.revision ?? '<n>'}” in their tools${data.revision ? '.' : ' after the first save is live.'}`,
      ]));
    const current = proposal ?? data.kit;
    const waits = !!settings.kitApprovalChain;
    const pending = data.pending;
    // Element.append writes a null child as the text "null", so optional parts go through add().
    const add = (...nodes) => card.append(...nodes.filter((node) => node != null));
    add(
      el('details', { class: 'tbl' }, el('summary', {}, 'All limits'),
      el('p', { class: 'sub flush' }, `Colour names: up to ${limits.maxColourName} characters. Kit label: up to ${limits.maxLabel} characters. Source file name: up to ${limits.maxSourceReference} characters, without paths or URLs.`),
      el('p', { class: 'sub flush' }, `Clear space: above 0 up to ${limits.maxClearSpace} mark heights. Minimum size: above 0 up to ${limits.maxMinPx} px and ${limits.maxMinMm} mm.`),
      el('p', { class: 'sub flush' }, `Logo ids: up to ${limits.maxAssetId} characters. Logo versions: 1 to ${limits.maxLogoVersion}. Reserved skill ids: up to ${limits.maxSkills}.`),
      el('p', { class: 'sub flush' }, `Imports: tokens up to ${fmtBytes(limits.imports.tokensMaxBytes)}, including expanded archives with up to ${limits.imports.tokensMaxParts} JSON parts. .lolly shares up to ${fmtBytes(limits.imports.lollyMaxBytes)}, with design-system.json up to ${fmtBytes(limits.imports.designSystemMaxBytes)}. SVG colour reading: up to ${fmtBytes(limits.imports.svgMaxBytes)} per logo.`)),
      data.revision ? el('p', { class: 'muted' }, `Revision ${data.revision}${data.source?.reference ? ` · from ${data.source.reference}` : ''}`) : null,
      pending ? el('p', { class: 'policy-warning' }, `The kit ${pending.action === 'remove' ? 'removal' : 'save'} is waiting for approval. `,
        el('a', { href: '#/approvals' }, `Open request ${pending.approvalId}`)) : null);

    if (!current && !pending) card.append(el('p', { class: 'muted' }, 'No kit yet. Import a tokens file or a .lolly share, or make a proposal from the logos.'));
    if (!pending) {
      const fileIn = el('input', { type: 'file', accept: '.json,.zip,.lolly,application/json,application/zip', class: 'sr-only', 'aria-label': 'Import a tokens file or a .lolly share' });
      const propose = (from, file) => run(async () => {
        const maxBytes = from === 'lolly' ? limits.imports.lollyMaxBytes : limits.imports.tokensMaxBytes;
        if (file && file.size > maxBytes) throw new Error(`This import can be up to ${fmtBytes(maxBytes)}.`);
        const res = await fetch(`${base}/import?from=${from}${file ? `&name=${encodeURIComponent(file.name)}` : ''}`, {
          method: 'POST', credentials: 'same-origin', headers: { 'content-type': file?.type || 'application/octet-stream' }, ...(file ? { body: file } : {}),
        });
        const out = await res.json();
        if (!res.ok) throw new Error(out?.error?.message ?? res.statusText);
        proposal = out.kit; warnings = out.warnings ?? []; data = { ...data, limits: out.limits }; render();
      });
      const importFile = (file) => { if (file) void propose(file.name.toLowerCase().endsWith('.lolly') ? 'lolly' : 'tokens', file); fileIn.value = ''; };
      fileIn.addEventListener('change', () => importFile(fileIn.files?.[0]));
      const drop = el('label', { class: 'verify-drop company-drop' }, fileIn, el('strong', {}, 'Import'), el('span', {}, 'Drop a tokens file or a .lolly share here, or choose a file'));
      drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('is-drag'); });
      drop.addEventListener('dragleave', () => drop.classList.remove('is-drag'));
      drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('is-drag'); importFile(e.dataTransfer?.files?.[0]); });
      card.append(drop, el('p', { class: 'programme-actions' },
        el('button', { onclick: () => propose('logos') }, 'Make from the logos'), el('span', { class: 'muted' }, 'Colours come only from SVG logos.')));
    }
    if (current) {
      const label = el('input', { value: current.label, required: 'required', maxlength: limits.maxLabel, 'aria-label': 'Kit label' });
      const rows = current.colours.map((colour) => {
        const name = el('input', { value: colour.name, required: 'required', maxlength: limits.maxColourName, 'aria-label': `Name for ${colour.value}` });
        const role = el('select', { 'aria-label': `Role for ${colour.value}` }, ...limits.colourRoles.map((r) => el('option', { value: r, ...(r === colour.role ? { selected: 'selected' } : {}) }, r[0].toUpperCase() + r.slice(1))));
        const row = { name, role, value: colour.value, removed: false };
        row.element = el('div', { class: 'programme-actions kit-colour-row' },
          el('span', { class: 'bedit-value' }, el('span', { class: 'bedit-swatch', style: `background:${colour.value}` }), el('span', { class: 'mono' }, colour.value)),
          field('Name', name), field('Role', role), el('button', { type: 'button', 'aria-label': `Remove ${colour.name}`, onclick: () => { row.removed = true; row.element.remove(); } }, 'Remove'));
        return row;
      });
      const rules = current.rules ?? {};
      const number = (value, bound, name) => el('input', { type: 'number', step: 'any', min: '0', max: bound, value: value ?? '', 'aria-label': name });
      const clear = number(rules.clearSpace?.value, limits.maxClearSpace, 'Clear space');
      const px = number(rules.minSize?.px, limits.maxMinPx, 'Minimum size in px');
      const mm = number(rules.minSize?.mm, limits.maxMinMm, 'Minimum size in mm');
      const treatments = limits.treatments.map((t) => ({ value: t, input: el('input', { type: 'checkbox', ...(rules.treatments?.includes(t) ? { checked: 'checked' } : {}) }) }));
      const ruleNote = el('p', { class: 'sub flush' });
      const treatmentsLabel = `fld-${nextFieldSeq()}`;
      const syncRules = () => { ruleNote.textContent = !clear.value && !px.value && !mm.value && !treatments.some((t) => t.input.checked)
        ? 'Lolly does not know the partner’s rules. Empty fields store no rule.'
        : 'Empty fields store no rule. Lolly does not know the partner’s rules for those fields.'; };
      for (const control of [clear, px, mm, ...treatments.map((t) => t.input)]) control.addEventListener('input', syncRules);
      syncRules();
      const form = el('form', { class: 'stack', onsubmit: (e) => {
        e.preventDefault();
        if (pending) return;
        void run(async () => {
          const nextRules = {}, minSize = {};
          for (const [control, name] of [[clear, 'Clear space'], [px, 'Minimum size in px'], [mm, 'Minimum size in mm']]) {
            if (control.value && (!Number.isFinite(Number(control.value)) || Number(control.value) <= 0)) throw new Error(`${name} must be above 0, or empty for no rule.`);
          }
          if (clear.value) nextRules.clearSpace = { value: Number(clear.value), unit: 'mark-height' };
          if (px.value) minSize.px = Number(px.value);
          if (mm.value) minSize.mm = Number(mm.value);
          if (Object.keys(minSize).length) nextRules.minSize = minSize;
          const ticks = treatments.filter((t) => t.input.checked).map((t) => t.value);
          if (ticks.length) nextRules.treatments = ticks;
          const next = { ...current, label: label.value.trim(), colours: rows.filter((r) => !r.removed).map((r) => ({ name: r.name.value.trim(), role: r.role.value, value: r.value })) };
          delete next.rules;
          if (Object.keys(nextRules).length) next.rules = nextRules;
          const out = await api(base, { method: 'PUT', body: next });
          data = out.pending ? { ...data, pending: { ...out.pending, action: 'save' } } : out;
          proposal = null; warnings = []; render();
          toast(out.pending ? 'The kit save is waiting for approval.' : `Saved kit revision ${out.revision}`);
        });
      } },
        proposal ? el('h3', {}, 'Proposal') : null,
        proposal ? el('p', { class: 'sub flush' }, 'Review the proposal and edit the rules before Save.') : null,
        ...warnings.map((w) => el('p', { class: 'policy-warning' }, w)),
        field('Kit label', label),
        el('h3', {}, 'Colours'), ...rows.map((r) => r.element),
        !rows.length ? el('p', { class: 'muted' }, 'No colours.') : null,
        el('h3', {}, 'Logo pins'),
        ...limits.logoSurfaces.map((surface) => el('p', { class: 'bedit-line' }, `${KIT_SURFACE_LABELS[surface] ?? surface}: `,
          current.logos[surface] ? `version ${current.logos[surface].version} ` : 'No pin',
          current.logos[surface] ? el('span', { class: 'muted mono' }, current.logos[surface].id) : null)),
        el('h3', {}, 'Placement rules'), ruleNote,
        el('div', { class: 'grant-fields' }, field('Clear space (of the mark’s height)', clear), field('Minimum size (px)', px), field('Minimum size (mm)', mm),
          el('div', { style: 'grid-column: 1 / -1' }, el('span', { class: 'field-label', id: treatmentsLabel }, 'Allowed treatments'),
            el('div', { class: 'chk-list', role: 'group', 'aria-labelledby': treatmentsLabel }, ...treatments.map((t) => el('label', { class: 'chk' }, t.input, t.value === 'on-photo' ? 'On photo' : t.value[0].toUpperCase() + t.value.slice(1)))))),
        el('p', { class: 'programme-actions' }, el('button', { class: 'primary' }, 'Save'),
          proposal ? el('button', { type: 'button', onclick: () => { proposal = null; warnings = []; render(); } }, 'Cancel proposal') : null,
          data.kit && !proposal ? armConfirmButton({ class: 'danger', type: 'button' }, 'Remove', 'Really remove?', () => run(async () => {
            const out = await api(base, { method: 'DELETE' });
            data = out.pending ? { ...data, pending: { ...out.pending, action: 'remove' } } : { kit: null, limits: data.limits };
            render();
            toast(out.pending ? 'The kit removal is waiting for approval.' : 'Removed the partner kit');
          })) : null));
      if (pending) for (const control of form.querySelectorAll('input, select, button')) control.disabled = true;
      card.append(form);
    } else card.append(el('p', { class: 'sub flush' }, 'Lolly does not know the partner’s rules.'));
    const approvalOn = el('input', { type: 'checkbox', ...(waits ? { checked: 'checked' } : {}), ...(!chains.length && !waits ? { disabled: 'disabled' } : {}) });
    const choices = settings.kitApprovalChain && !chains.some((c) => c.id === settings.kitApprovalChain)
      ? [{ id: settings.kitApprovalChain, name: `${settings.kitApprovalChain} (unavailable)` }, ...chains] : chains;
    const chain = el('select', { 'aria-label': 'Kit approval chain' }, ...choices.map((c) => el('option', { value: c.id, ...(c.id === settings.kitApprovalChain ? { selected: 'selected' } : {}) }, c.name || c.id)));
    const chainHost = el('div', {}, choices.length ? field('Kit approval chain', chain) : el('p', { class: 'muted' }, 'No approval chains yet. Make one in Approvals first.'));
    chainHost.hidden = !approvalOn.checked;
    approvalOn.addEventListener('change', () => { chainHost.hidden = !approvalOn.checked; });
    const status = el('span');
    const policyNote = el('p', { class: 'sub flush' });
    const syncPolicy = () => {
      const on = !!settings.kitApprovalChain;
      status.className = `status ${on ? 'live' : 'expired'}`;
      status.textContent = on ? 'On' : 'Off';
      policyNote.textContent = on ? 'Save and Remove submit a change that waits for approval.' : 'Off by default. Save and Remove apply as soon as you confirm the change.';
    };
    syncPolicy();
    add(
      el('label', { class: 'chk' }, approvalOn, 'Kit changes need approval', status), policyNote,
      !choices.length ? el('p', { class: 'sub flush' }, 'Add an approval chain to turn this on.') : null,
      chainHost, el('button', { onclick: () => run(async () => {
        const out = await api(`${base.replace(/\/kit$/, '/profile')}/settings`, { method: 'PUT', body: { kitApprovalChain: approvalOn.checked ? chain.value : null } });
        settings = out.settings; syncPolicy(); toast('Saved the kit approval setting');
      }) }, 'Save approval setting'), err);
  };
  render();
  return card;
}

// Templates published to a programme (plans/82 M2): a template of one of your
// tools with the inputs partners may change, or a Share with rules file, which
// brings its own rules. Partners find them on their home and in each tool.
async function programmeTemplates(p, host) {
  let data, programmes;
  try {
    [data, programmes] = await Promise.all([
      api(`/api/v1/programmes/${encodeURIComponent(p.id)}/templates`),
      api('/api/v1/programmes').then((r) => r.programmes ?? []).catch(() => []),
    ]);
  } catch (e) { host.replaceChildren(el('p', { class: 'form-err' }, e.message)); return; }
  const reload = () => programmeTemplates(p, host);
  const base = `/api/v1/programmes/${encodeURIComponent(p.id)}/templates`;
  const bare = (id) => encodeURIComponent(id.replace(/^inst\//, ''));
  const day = (iso) => new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  // Who can get a template from here: this programme and its companies, then
  // the other programmes, so one template can reach several.
  const audienceChoices = [
    ...data.reach,
    ...programmes.filter((o) => o.id !== p.id).map((o) => ({ group: o.group, label: `Everyone in ${o.name}` })),
  ];
  // A ticked company says which programme it is in, so a company ticked on its
  // own reads plainly as "only them", and ticked with its programme as no change.
  const audiencePicker = (chosen) => {
    const picked = new Set(chosen);
    const note = el('p', { class: 'sub flush template-audience-note' });
    const sync = () => {
      const companies = audienceChoices.filter((a) => a.group.startsWith('company-') && picked.has(a.group)).map((a) => a.label);
      const whole = picked.has(`programme-${p.id}`);
      note.textContent = !companies.length ? ''
        : `${companies.join(' and ')} ${companies.length === 1 ? 'is' : 'are'} in ${p.name}. ${whole ? `Everyone in ${p.name} gets it.` : `Only ${companies.length === 1 ? companies[0] : 'they'} ${companies.length === 1 ? 'gets' : 'get'} it, not everyone in ${p.name}.`}`;
      note.hidden = !companies.length;
    };
    const list = el('div', { class: 'chk-list template-audience' }, ...audienceChoices.map((a) => {
      const cb = el('input', { type: 'checkbox', ...(picked.has(a.group) ? { checked: 'checked' } : {}) });
      cb.addEventListener('change', () => { if (cb.checked) picked.add(a.group); else picked.delete(a.group); sync(); });
      return el('label', { class: 'chk' }, cb, el('span', {}, a.label));
    }));
    sync();
    return { list: el('div', { class: 'stack' }, list, note), value: () => audienceChoices.map((a) => a.group).filter((g) => picked.has(g)) };
  };
  // Which inputs partners may change, with the count always in view, so a
  // template is never published with everything open by accident.
  // Colourway and mode sit below the inputs, ticked unless the template keeps
  // its own: they are the brand's approved choices, and they move every colour
  // the tool takes from the design system.
  const rulesPicker = (inputs, editable, fixedTheme = false) => {
    const open = new Set(editable ?? inputs.map((i) => i.id));
    const theme = el('input', { type: 'checkbox', ...(fixedTheme ? {} : { checked: 'checked' }) });
    const count = el('strong', { class: 'template-count' });
    const sync = () => { count.textContent = `Partners can change ${open.size} of ${inputs.length} input${inputs.length === 1 ? '' : 's'}`; };
    const list = el('div', { class: 'chk-list template-inputs' }, ...inputs.map((i) => {
      const cb = el('input', { type: 'checkbox', ...(open.has(i.id) ? { checked: 'checked' } : {}) });
      cb.addEventListener('change', () => { if (cb.checked) open.add(i.id); else open.delete(i.id); sync(); });
      return el('label', { class: 'chk' }, cb, el('span', {}, i.label));
    }));
    sync();
    return {
      el: el('div', { class: 'stack template-rules' }, count, el('p', { class: 'sub flush' }, 'Untick what stays as the template has it.'), list,
        el('div', { class: 'chk-list template-theme' }, el('label', { class: 'chk' }, theme, el('span', {}, 'Colourway and mode')))),
      // Every input open is the same as no rules at all.
      value: () => (open.size === inputs.length ? null : inputs.map((i) => i.id).filter((id) => open.has(id))),
      fixedTheme: () => !theme.checked,
    };
  };
  // Templates only (plans/82 M2 W5): one switch per tool for this programme, off by
  // default. The open-tool line above it points to it.
  const onlyTools = new Set(data.templatesOnly ?? []);
  // The open-tool line, for the other programmes a template reaches: this programme's
  // own switch says the same for this programme, so the card says it once.
  const openNote = (toolName, otherProgrammes) => el('p', { class: 'policy-warning template-open-note' },
    `People in ${otherProgrammes.join(' and ')} can also open ${toolName} on its own, outside these rules. To keep them inside, turn on “Partners use ${toolName} only through its published templates” in ${otherProgrammes.length === 1 ? 'that programme' : 'those programmes'}.`);
  // Who in this programme has a live template for a tool: everyone, some companies, or no one.
  const companyLabels = new Map(data.reach.filter((r) => r.group.startsWith('company-')).map((r) => [r.group, r.label]));
  const coverage = (toolId) => {
    const live = data.templates.filter((t) => t.kind === 'template' && t.toolId === toolId && !t.retired && t.state !== 'submitted');
    const groups = new Set(live.flatMap((t) => t.groups));
    if (groups.has(`programme-${p.id}`)) return { everyone: true, companies: [] };
    return { everyone: false, companies: [...companyLabels].filter(([g]) => groups.has(g)).map(([, label]) => label) };
  };
  const gapLine = (toolId, toolName) => {
    const c = coverage(toolId);
    if (c.everyone) return null;
    const who = c.companies.join(' and ');
    return el('p', { class: 'policy-warning template-gap' }, c.companies.length
      ? `Only ${who} ${c.companies.length === 1 ? 'has' : 'have'} a ${toolName} template. Others in ${p.name} cannot use ${toolName}.`
      : `No one in ${p.name} has a ${toolName} template, so no one there can use ${toolName}.`);
  };
  const onlySwitch = (toolId, toolName) => {
    const on = onlyTools.has(toolId);
    const cb = el('input', { type: 'checkbox', ...(on ? { checked: 'checked' } : {}) });
    const swErr = errSpan();
    cb.addEventListener('change', async () => {
      swErr.textContent = '';
      try {
        await api(`/api/v1/programmes/${encodeURIComponent(p.id)}/templates-only/${encodeURIComponent(toolId)}`, { method: 'PUT', body: { on: cb.checked } });
        toast(cb.checked ? `People in ${p.name} now use ${toolName} only through its published templates` : `People in ${p.name} can open ${toolName} on its own again`);
        reload();
      } catch (ex) { cb.checked = !cb.checked; swErr.textContent = ex.message; }
    });
    return el('div', { class: 'stack template-only' },
      el('label', { class: 'chk' }, cb, el('span', {}, `Partners use ${toolName} only through its published templates`)),
      el('p', { class: 'sub flush' }, on
        ? `${toolName} is not in their gallery or search. Its Start chooser offers only the templates published to them, and a server render must name one. Copies they saved before keep opening.`
        : `Off: people in ${p.name} can also open ${toolName} on its own, outside these rules.`),
      on ? gapLine(toolId, toolName) : null,
      swErr);
  };
  // "Takes from the company" (plans/82 M3): which inputs fill from each
  // partner company's details. One select per input, nothing chosen by default.
  const fields = data.companyFields ?? [];
  const fieldLabel = (id) => fields.find((f) => f.id === id)?.label ?? id;
  // A picture input takes a logo or the mark, a text input takes a detail; an
  // input of unknown type is offered both. The current choice stays listed.
  const fieldsFor = (input, bound) => fields.filter((f) => !input.type || !f.kind || f.id === bound
    || (input.type === 'asset' ? f.kind === 'logo' : f.kind === 'text'));
  const bindingsPicker = (inputs, bindings, kind) => {
    const selects = new Map(inputs.map((i) => [i.id, el('select', { 'aria-label': `What ${i.label} takes from the company` },
      el('option', { value: '' }, 'Not from the company'),
      ...fieldsFor(i, bindings?.[i.id]).map((f) => el('option', { value: f.id, ...(bindings?.[i.id] === f.id ? { selected: 'selected' } : {}) }, f.label)))]));
    return {
      el: el('div', { class: 'stack template-bindings' },
        el('strong', {}, 'Takes from the company'),
        el('p', { class: 'sub flush' }, kind === 'rules-tool'
          ? 'Each input you choose here is filled from the partner’s company details and fixed there.'
          : 'Each input you choose here is filled from the partner’s company details. An input partners cannot change is fixed to their company’s value; one they can change starts from it.'),
        el('div', { class: 'grant-fields' }, ...inputs.map((i) => field(i.label, selects.get(i.id))))),
      value: () => {
        const out = Object.fromEntries([...selects].filter(([, sel]) => sel.value).map(([id, sel]) => [id, sel.value]));
        return Object.keys(out).length ? out : null;
      },
    };
  };
  const switchShown = new Set();
  const uploadRules = async (file, path) => {
    const res = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: file });
    const out = await res.json().catch(() => null);
    if (!res.ok) throw new Error(out?.error?.message ?? res.statusText);
    return out;
  };

  // "This template is for" (plans/82 M7): the purposes an agent's request can start
  // from it, in the engine's own words, checked by the server against its rules.
  const vocab = data.intentVocabulary ?? { purposes: [], surfaces: [], roles: [] };
  const sentence = (id) => { const words = id.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/-/g, ' ').toLowerCase(); return words.charAt(0).toUpperCase() + words.slice(1); };
  const intentLine = (intents) => {
    const purposes = intents.map((e) => sentence(e.purpose)).join(' · ');
    const surfaces = [...new Set(intents.flatMap((e) => Object.keys(e.surfaces ?? {})))].map(sentence);
    return surfaces.length ? `${purposes} · ${surfaces.join(', ')}` : purposes;
  };
  const intentsEditor = (t, done) => {
    const first = t.intents?.[0] ?? {};
    const chosenPurposes = new Set((t.intents ?? []).map((e) => e.purpose));
    const chosenSurfaces = new Set(Object.keys(first.surfaces ?? {}));
    const purposeList = el('div', { class: 'chk-list template-purposes' }, ...vocab.purposes.map((v) => {
      const cb = el('input', { type: 'checkbox', ...(chosenPurposes.has(v.id) ? { checked: 'checked' } : {}) });
      cb.addEventListener('change', () => { if (cb.checked) chosenPurposes.add(v.id); else chosenPurposes.delete(v.id); });
      return el('label', { class: 'chk' }, cb, el('span', {}, sentence(v.id)), el('span', { class: 'muted' }, ` ${v.meaning}`));
    }));
    const surfaceList = el('div', { class: 'chk-list template-surfaces' }, ...vocab.surfaces.map((id) => {
      const cb = el('input', { type: 'checkbox', ...(chosenSurfaces.has(id) ? { checked: 'checked' } : {}) });
      cb.addEventListener('change', () => { if (cb.checked) chosenSurfaces.add(id); else chosenSurfaces.delete(id); });
      return el('label', { class: 'chk' }, cb, el('span', {}, sentence(id)));
    }));
    // Which input takes each piece of content, among the ones partners or their company fill.
    const open = t.editable ? new Set([...t.editable, ...Object.keys(t.bindings ?? {})]) : null;
    const inputs = t.inputs.filter((i) => !open || open.has(i.id));
    const roleOf = (inputId) => Object.entries(first.roles ?? {}).find(([, id]) => id === inputId)?.[0]
      ?? ((first.needs ?? []).includes(inputId) || vocab.roles.some((r) => r.id === inputId && (first.needs ?? []).includes(r.id)) ? inputId : '');
    const roleRows = inputs.map((i) => {
      const fits = vocab.roles.filter((r) => !i.type || r.types.includes(i.type));
      const current = roleOf(i.id);
      const sel = el('select', { 'aria-label': `What ${i.label} gives` }, el('option', { value: '' }, 'Nothing an agent fills'),
        ...fits.map((r) => el('option', { value: r.id, ...(r.id === current ? { selected: 'selected' } : {}) }, sentence(r.id))));
      const needed = el('input', { type: 'checkbox', ...(current && (first.needs ?? []).includes(current) ? { checked: 'checked' } : {}) });
      return { input: i, sel, needed, el: el('div', { class: 'template-role' }, field(i.label, sel), el('label', { class: 'chk' }, needed, el('span', {}, 'Needed'))) };
    });
    const saveErr = errSpan();
    const value = () => {
      const roles = {};
      const needs = [];
      for (const r of roleRows) {
        if (!r.sel.value) continue;
        if (r.sel.value !== r.input.id) roles[r.sel.value] = r.input.id;
        if (r.needed.checked) needs.push(r.sel.value);
      }
      const surfaces = Object.fromEntries([...chosenSurfaces].map((id) => [id, {}]));
      return [...chosenPurposes].map((purpose) => ({ purpose, ...(needs.length ? { needs } : {}), ...(Object.keys(roles).length ? { roles } : {}), ...(chosenSurfaces.size ? { surfaces } : {}) }));
    };
    return el('div', { class: 'stack template-intents-editor' },
      el('strong', {}, 'This template is for'),
      el('p', { class: 'sub flush' }, 'When an agent says what a piece has to do, a template that serves that purpose can be chosen, starting from its values. Partners’ agents see it only if it is published to them.'),
      field('Purposes', purposeList), field('Shapes it draws', surfaceList),
      roleRows.length ? el('div', { class: 'stack' }, el('span', { class: 'field-label' }, 'Content an agent gives'), ...roleRows.map((r) => r.el)) : null,
      el('p', { class: 'programme-actions' },
        el('button', { class: 'primary', onclick: async () => {
          saveErr.textContent = '';
          const intents = value();
          try { await api(`${base}/${bare(t.id)}`, { method: 'PUT', body: { intents: intents.length ? intents : null } }); toast(`Saved what ${t.name} is for`); reload(); }
          catch (ex) { saveErr.textContent = ex.message; }
        } }, 'Save'),
        t.intents ? el('button', { onclick: async () => {
          saveErr.textContent = '';
          try { await api(`${base}/${bare(t.id)}`, { method: 'PUT', body: { intents: null } }); toast(`${t.name} is for no purpose now`); reload(); }
          catch (ex) { saveErr.textContent = ex.message; }
        } }, 'Clear') : null,
        el('button', { onclick: done }, 'Cancel')),
      saveErr);
  };

  const row = (t) => {
    const err = errSpan();
    const panel = el('div', { class: 'stack template-panel', hidden: 'hidden' });
    const showPanel = (...nodes) => { panel.replaceChildren(...nodes); panel.hidden = !nodes.length; };
    const kindLine = t.kind === 'rules-tool' ? 'Share with rules file, made in Design' : `${t.toolName} template`;
    // A rules tool fixes each input it takes from the company.
    const canChange = t.kind === 'rules-tool' || t.editable
      ? (t.inputs.filter((i) => (t.editable ?? []).includes(i.id) && !(t.kind === 'rules-tool' && t.bindings?.[i.id])).map((i) => i.label).join(', ') || 'Nothing')
      : `Everything (${t.inputs.length} input${t.inputs.length === 1 ? '' : 's'})`;
    const change = el('button', { onclick: () => {
      const who = audiencePicker(t.groups);
      const rules = t.kind === 'template' ? rulesPicker(t.inputs, t.editable, t.fixedTheme) : null;
      const takes = t.inputs.length && fields.length ? bindingsPicker(t.inputs, t.bindings, t.kind) : null;
      const saveErr = errSpan();
      showPanel(
        field('Who gets it', who.list),
        rules ? rules.el : el('p', { class: 'sub flush' }, 'A Share with rules file brings its own rules. Change them in Lolly, then upload a new version.'),
        takes ? takes.el : null,
        el('p', { class: 'programme-actions' },
          el('button', { class: 'primary', onclick: async () => {
            saveErr.textContent = '';
            try {
              await api(`${base}/${bare(t.id)}`, { method: 'PUT', body: { groups: who.value(), ...(rules ? { editable: rules.value(), fixedTheme: rules.fixedTheme() } : {}), ...(takes ? { bindings: takes.value() } : {}) } });
              toast(`Saved ${t.name}`); reload();
            } catch (ex) { saveErr.textContent = ex.message; }
          } }, 'Save'),
          el('button', { onclick: () => showPanel() }, 'Cancel')),
        saveErr);
    } }, 'Change');
    const fileInput = el('input', { type: 'file', accept: '.lolly', hidden: 'hidden' });
    fileInput.addEventListener('change', async () => {
      const f = fileInput.files?.[0];
      if (!f) return;
      err.textContent = '';
      try { const out = await uploadRules(f, `${base}/${bare(t.id)}/versions`); toast(`Version ${out.version} of ${t.name} published`); reload(); }
      catch (ex) { err.textContent = ex.message; fileInput.value = ''; }
    });
    const newVersion = el('button', { onclick: () => {
      if (t.kind === 'rules-tool') { fileInput.click(); return; }
      const same = data.candidates.filter((c) => c.toolId === t.toolId);
      if (!same.length) { showPanel(el('p', { class: 'muted' }, `Save the changed ${t.toolName} template in Lolly and submit it to the catalog, then come back here.`)); return; }
      const pick = el('select', { 'aria-label': 'New version from' }, ...same.map((c) => el('option', { value: c.id }, c.name)));
      const vErr = errSpan();
      showPanel(field('New version from', pick),
        el('p', { class: 'sub flush' }, 'Partners keep what they changed in their saved copies and are told a new version is ready.'),
        el('p', { class: 'programme-actions' },
          el('button', { class: 'primary', onclick: async () => {
            vErr.textContent = '';
            try { const out = await api(`${base}/${bare(t.id)}/versions`, { method: 'POST', body: { from: pick.value } }); toast(`Version ${out.version} of ${t.name} published`); reload(); }
            catch (ex) { vErr.textContent = ex.message; }
          } }, 'Publish this version'),
          el('button', { onclick: () => showPanel() }, 'Cancel')),
        vErr);
    } }, 'New version');
    const retire = el('button', { class: 'danger', onclick: () => {
      const others = data.templates.filter((o) => o.id !== t.id && !o.retired);
      const pick = el('select', { 'aria-label': 'Replaced by' }, el('option', { value: '' }, 'Nothing'), ...others.map((o) => el('option', { value: o.id }, o.name)));
      const rErr = errSpan();
      showPanel(
        el('p', { class: 'flush' }, el('strong', {}, `Retire ${t.name}?`)),
        el('p', { class: 'sub flush' }, 'It leaves partners’ homes and tool choosers now. Saved copies keep working and say it was retired.'),
        others.length ? field('Replaced by (optional)', pick) : null,
        el('p', { class: 'programme-actions' },
          el('button', { class: 'danger', onclick: async () => {
            rErr.textContent = '';
            try { await api(`${base}/${bare(t.id)}/retire`, { method: 'POST', body: { ...(pick.value ? { replacedBy: pick.value } : {}) } }); toast(`Retired ${t.name}`); reload(); }
            catch (ex) { rErr.textContent = ex.message; }
          } }, 'Retire'),
          el('button', { onclick: () => showPanel() }, 'Cancel')),
        rErr);
    } }, 'Retire');
    const restore = el('button', { onclick: async () => {
      err.textContent = '';
      try { await api(`${base}/${bare(t.id)}/restore`, { method: 'POST' }); toast(`Published ${t.name} again`); reload(); }
      catch (ex) { err.textContent = ex.message; }
    } }, 'Publish again');
    const purposes = t.kind === 'template' && vocab.purposes.length ? el('button', { onclick: () => showPanel(intentsEditor(t, () => showPanel())) }, 'Purposes') : null;
    const version = t.kind === 'rules-tool' ? (t.toolVersion ?? String(t.version)) : String(t.version);
    return el('div', { class: 'template-row' },
      el('div', { class: 'template-cells' },
        el('div', { class: 'template-name' },
          el('strong', {}, t.name),
          el('div', { class: 'muted' }, kindLine),
          t.rebuilt ? el('div', { class: 'muted' }, 'Rebuilt with this workspace’s Design') : null,
          t.state === 'submitted' ? el('span', { class: 'status review' }, 'Waiting for review') : null,
          t.retired ? el('span', { class: 'status revoked' }, `Retired ${day(t.retired.at)}${t.retired.replacedByName ? `, replaced by ${t.retired.replacedByName}` : ''}`) : null),
        el('div', {}, el('div', { class: 'template-label' }, 'Who gets it'), t.audience.map((a) => a.label).join(', ')),
        el('div', {}, el('div', { class: 'template-label' }, 'Partners can change'), canChange,
          t.bindings ? el('div', { class: 'muted template-takes' }, `From the company: ${Object.entries(t.bindings).map(([id, f]) => `${t.inputs.find((i) => i.id === id)?.label ?? id} (${fieldLabel(f)})`).join(', ')}`) : null),
        el('div', {}, el('div', { class: 'template-label' }, 'Version'), version, el('div', { class: 'muted' }, `Published ${day(t.publishedAt)}`)),
        el('div', { class: 'programme-actions template-actions' }, ...(t.retired ? [restore] : [change, ...(purposes ? [purposes] : []), newVersion, retire]), fileInput)),
      t.kind === 'template' && t.intents?.length ? el('p', { class: 'flush template-intents' }, el('span', { class: 'template-label' }, 'This template is for: '), intentLine(t.intents)) : null,
      t.toolOpenTo?.filter((n) => n !== p.name).length && !t.retired ? openNote(t.toolName, t.toolOpenTo.filter((n) => n !== p.name)) : null,
      // The switch, once per tool, on the first live row that starts it.
      t.kind === 'template' && !t.retired && (p.tools.includes(t.toolId) || onlyTools.has(t.toolId)) && !switchShown.has(t.toolId)
        ? (switchShown.add(t.toolId), onlySwitch(t.toolId, t.toolName)) : null,
      panel, err);
  };

  // Publishing: a catalog template, or a Share with rules file.
  const UPLOAD = 'upload';
  const source = el('select', { 'aria-label': 'Template' },
    el('option', { value: '', selected: 'selected' }, 'Choose a template'),
    ...data.candidates.map((c) => el('option', { value: c.id }, `${c.name} (${c.toolName})`)),
    el('option', { value: UPLOAD }, 'Upload a Share with rules file (.lolly)'));
  const file = el('input', { type: 'file', accept: '.lolly', 'aria-label': 'Share with rules file' });
  const fileField = field('Share with rules file', file, { class: 'template-file' });
  const who = audiencePicker([`programme-${p.id}`]);
  const rulesHost = el('div', { class: 'stack' });
  const pubErr = errSpan();
  const publish = el('button', { class: 'primary', disabled: 'disabled' }, 'Publish');
  let rules = null;
  const sync = () => {
    const chosen = data.candidates.find((c) => c.id === source.value);
    fileField.hidden = source.value !== UPLOAD;
    rules = chosen ? rulesPicker(chosen.inputs, null) : null;
    const publishNote = (toolName) => el('p', { class: 'policy-warning template-open-note' },
      `People in ${p.name} can also open ${toolName} on its own, outside these rules. Once it is published, its row has a switch to keep them inside.`);
    rulesHost.replaceChildren(...(rules ? [rules.el, ...(p.tools.includes(chosen.toolId) && !onlyTools.has(chosen.toolId) ? [publishNote(chosen.toolName)] : [])]
      : source.value === UPLOAD ? [el('p', { class: 'sub flush' }, 'A Share with rules file brings its own rules: partners change only what its designer chose.')] : []));
    publish.disabled = !source.value;
  };
  source.addEventListener('change', sync);
  sync();
  publish.addEventListener('click', async () => {
    pubErr.textContent = '';
    const groups = who.value();
    if (!groups.length) { pubErr.textContent = 'Choose who gets it.'; return; }
    publish.disabled = true;
    try {
      if (source.value === UPLOAD) {
        const f = file.files?.[0];
        if (!f) { pubErr.textContent = 'Choose the .lolly file Share with rules downloaded.'; publish.disabled = false; return; }
        const out = await uploadRules(f, `${base}/rules-file?${new URLSearchParams({ groups: groups.join(',') })}`);
        toast(out.state === 'submitted' ? 'Sent. It is waiting for review.' : 'Published');
      } else {
        await api(base, { method: 'POST', body: { from: source.value, groups, editable: rules?.value() ?? null, fixedTheme: rules?.fixedTheme() ?? false } });
        toast('Published');
      }
      reload();
    } catch (ex) { pubErr.textContent = ex.message; publish.disabled = false; }
  });

  const current = data.templates;
  const rowEls = current.map(row);
  // A switch left on for a tool with no live template here still shows, with its gap line.
  const orphanSwitches = [...onlyTools].filter((toolId) => !switchShown.has(toolId))
    .map((toolId) => onlySwitch(toolId, (data.templatesOnlyTools ?? []).find((x) => x.id === toolId)?.name ?? toolId));
  host.replaceChildren(el('div', { class: 'card stack' },
    headingWithTip('h2', 'Templates',
      `Starting points people in ${p.name} see on their home and in each tool. They change only what the template allows.`),
    current.length ? el('div', { class: 'template-list' }, ...rowEls) : el('p', { class: 'muted' }, 'No templates yet.'),
    ...orphanSwitches,
    el('details', { class: 'compose-section', open: current.length ? null : 'true' },
      el('summary', {}, el('span', { class: 'section-h' }, 'Publish a template')),
      el('div', { class: 'stack' },
        el('div', { class: 'grant-fields' }, field('Template', source), fileField),
        field('Who gets it', who.list),
        rulesHost,
        el('p', {}, publish),
        pubErr))));
}

// People, companies and ending a partnership (plans/82 M1 part 2). Every step
// that changes something shows what it will do first and asks once.
async function programmePeople(p, host, lastResult = null) {
  let data, domains, folderData;
  try {
    [data, { domains }, folderData] = await Promise.all([
      api(`/api/v1/programmes/${encodeURIComponent(p.id)}/people`),
      api(`/api/v1/partner-domains?programme=${encodeURIComponent(p.id)}`),
      api(`/api/v1/programmes/${encodeURIComponent(p.id)}/folders`),
    ]);
  } catch (e) { host.replaceChildren(el('p', { class: 'form-err' }, e.message)); return; }
  const reload = () => programmePeople(p, host);
  // An end date in a list is a whole day in UTC (it ends at 23:59:59 UTC), so
  // it reads back as that same day wherever the admin is.
  const day = (iso) => iso ? `${new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' })} (UTC)` : '';

  // Companies.
  const companyName = el('input', { placeholder: 'Acme Distribution', 'aria-label': 'Company name' });
  const companyErr = errSpan();
  const companiesCard = el('div', { class: 'card stack' },
    headingWithTip('h2', 'Companies',
      'The partner organisations in this programme. A company can have its own input rules and collections, and people can be added to it. Open one to set up its logos and details, once, for every piece its people make.'),
    data.companies.length
      ? el('p', { class: 'chips' }, ...data.companies.map((c) => el('a', { class: 'chip', href: `#/programmes?id=${encodeURIComponent(p.id)}&company=${encodeURIComponent(c.id)}` }, c.name)))
      : el('p', { class: 'muted' }, 'No companies yet.'),
    el('form', { class: 'formrow', onsubmit: async (e) => {
      e.preventDefault(); companyErr.textContent = '';
      const name = companyName.value.trim(); const id = slugOf(name);
      if (!id) { companyErr.textContent = 'Name the company.'; return; }
      try { await api(`/api/v1/programmes/${encodeURIComponent(p.id)}/companies/${id}`, { method: 'PUT', body: { name } }); toast(`Added ${name}`); reload(); }
      catch (ex) { companyErr.textContent = ex.message; }
    } }, field('New company', companyName), el('div', {}, el('button', {}, 'Add company'))),
    companyErr);

  // Domains (plans/82 M1 part 2b): anyone who signs in with a verified address
  // at one of these joins. Each says plainly how it was proved.
  const domainState = (d) => {
    if (d.status === 'asserted') {
      return [el('span', { class: 'status review' }, 'Admin-asserted'),
        el('div', { class: 'muted' }, `By ${d.asserted.by.name}, ${day(d.asserted.at)}${d.asserted.reason ? `. Reason: ${d.asserted.reason}` : ''}`)];
    }
    if (d.status === 'verified') {
      return [el('span', { class: 'status live' }, 'DNS verified'), el('div', { class: 'muted' }, `Record found ${day(d.verifiedAt)}, looked up again every day`)];
    }
    if (d.status === 'paused') {
      return [el('span', { class: 'status revoked' }, 'Paused'),
        el('div', { class: 'muted' }, `The DNS record was not found on ${day(d.missingSince)}. Nobody new joins until it is back; people already in keep their access.`)];
    }
    return [el('span', { class: 'status expired' }, 'Waiting for the DNS record'),
      el('div', { class: 'muted' }, d.lastError ? `The last lookup failed (${d.lastError}). Lolly Work tries again every hour.` : 'Lolly Work looks for it every hour.')];
  };
  const domainRow = (d) => {
    const rule = d.rules.find((r) => r.programme.id === p.id) ?? {};
    const rowErr = errSpan();
    const check = d.proof === 'txt' ? el('button', { onclick: async () => {
      rowErr.textContent = ''; check.disabled = true;
      try {
        const r = await api(`/api/v1/partner-domains/${encodeURIComponent(d.domain)}/check`, { method: 'POST' });
        toast(r.status === 'verified' ? `${d.domain}: record found${r.joined.length ? `, ${r.joined.length} joined` : ''}` : `${d.domain}: record not found yet`);
        reload();
      } catch (ex) { rowErr.textContent = ex.message; check.disabled = false; }
    } }, 'Check now') : null;
    const assertBtn = d.proof === 'txt' ? armConfirmButton({}, 'Activate without DNS', 'Activate on your say-so?', async (disarm) => {
      rowErr.textContent = '';
      try {
        const r = await api(`/api/v1/partner-domains/${encodeURIComponent(d.domain)}`, { method: 'PUT', body: { proof: 'admin' } });
        toast(`${d.domain} is active${r.joined.length ? `: ${r.joined.length} joined` : ''}`); reload();
      } catch (ex) { rowErr.textContent = ex.message; disarm(); }
    }) : null;
    const toDns = d.proof === 'admin' ? el('button', { onclick: async () => {
      rowErr.textContent = ''; toDns.disabled = true;
      try {
        const r = await api(`/api/v1/partner-domains/${encodeURIComponent(d.domain)}`, { method: 'PUT', body: { proof: 'txt' } });
        toast(r.status === 'verified' ? `${d.domain}: DNS record found` : `${d.domain} now waits for its DNS record`); reload();
      } catch (ex) { rowErr.textContent = ex.message; toDns.disabled = false; }
    } }, 'Prove by DNS instead') : null;
    const remove = armConfirmButton({ class: 'danger' }, 'Remove', 'Really remove?', async (disarm) => {
      rowErr.textContent = '';
      try { await api(`/api/v1/partner-domains/${encodeURIComponent(d.domain)}?programme=${encodeURIComponent(p.id)}`, { method: 'DELETE' }); toast(`Removed ${d.domain}`); reload(); }
      catch (ex) { rowErr.textContent = ex.message; disarm(); }
    });
    const record = d.status === 'pending' || d.status === 'paused' ? el('div', { class: 'domain-record stack' },
      el('p', { class: 'flush' }, `Ask whoever runs ${d.domain} to publish this TXT record:`),
      el('dl', { class: 'domain-record-fields' },
        el('dt', {}, 'Name'), el('dd', {}, el('code', {}, d.txt.name), ' ', copyButton(() => d.txt.name, 'Copy')),
        el('dt', {}, 'Value'), el('dd', {}, el('code', {}, d.txt.value), ' ', copyButton(() => d.txt.value, 'Copy')))) : null;
    return el('div', { class: 'domain-row stack' },
      el('div', { class: 'domain-head' },
        el('strong', {}, d.domain),
        el('span', {}, rule.company ? rule.company.name : 'No company'),
        el('span', {}, rule.endsAt ? `Ends ${day(rule.endsAt)}` : 'No end date'),
        el('span', {}, d.members ? `${d.members} ${d.members === 1 ? 'person' : 'people'} joined through it so far` : 'Nobody joined through it yet')),
      el('div', {}, ...domainState(d)),
      record,
      el('p', { class: 'flush programme-actions' }, check, assertBtn, toDns, remove),
      rowErr);
  };
  const domainInput = el('input', { placeholder: 'partner.example', 'aria-label': 'Domain', autocapitalize: 'off', spellcheck: 'false' });
  const domainCompany = el('select', { 'aria-label': 'Company' }, el('option', { value: '' }, 'No company'),
    ...data.companies.map((c) => el('option', { value: c.id }, c.name)));
  const domainEnds = el('input', { type: 'date', 'aria-label': 'End date' });
  const domainReason = el('input', { placeholder: 'Optional, for example the partner agreement', 'aria-label': 'Reason' });
  const domainOut = el('div', { class: 'stack' });
  const domainErr = errSpan();
  const domainBody = (extra) => ({ programme: p.id, ...(domainCompany.value ? { company: domainCompany.value } : {}),
    ...(domainEnds.value ? { endsAt: domainEnds.value } : {}), ...extra });
  const addDomain = async (body, btn) => {
    domainErr.textContent = ''; btn.disabled = true;
    const domain = domainInput.value.trim().toLowerCase();
    try {
      const r = await api(`/api/v1/partner-domains/${encodeURIComponent(domain)}`, { method: 'PUT', body: domainBody(body) });
      const active = r.status === 'verified' || r.status === 'asserted';
      const movedNote = r.moved?.length ? ` ${r.moved.length} staff ${r.moved.length === 1 ? 'account' : 'accounts'} moved in as you chose.` : '';
      toast((active ? `Added ${r.domain}${r.joined.length ? `: ${r.joined.length} joined now.` : '.'}` : `Added ${r.domain}. Publish its DNS record to activate the domain.`) + movedNote);
      reload();
    } catch (ex) { domainErr.textContent = ex.message; btn.disabled = false; }
  };
  const domainPreview = async () => {
    domainErr.textContent = ''; domainOut.replaceChildren();
    const domain = domainInput.value.trim().toLowerCase();
    if (!domain) { domainErr.textContent = 'Type a domain.'; domainInput.focus(); return; }
    try {
      const dry = await api(`/api/v1/partner-domains/${encodeURIComponent(domain)}`, { method: 'PUT', body: domainBody({ dryRun: true }) });
      // Staff stay as they are unless the admin ticks the box below: joining a
      // programme would narrow them to it (plans/82 M1 part 2b, review).
      const staff = dry.accounts.filter((a) => a.staff);
      const others = dry.accounts.filter((a) => !a.staff);
      const joins = others.filter((a) => a.joins);
      const moveBox = el('input', { type: 'checkbox' });
      const moveIds = () => (moveBox.checked ? staff.map((a) => a.id) : []);
      const withMoves = (extra) => ({ ...extra, ...(moveIds().length ? { moveStaff: moveIds() } : {}) });
      const viaDns = el('button', { class: 'primary', onclick: () => addDomain(withMoves({}), viaDns) }, 'Add, proved by DNS');
      const viaAdmin = armConfirmButton({}, 'Add on my say-so', 'Add without DNS?', (disarm) => addDomain(withMoves({ proof: 'admin', ...(domainReason.value.trim() ? { reason: domainReason.value.trim() } : {}) }), viaAdmin).finally(disarm));
      const person = (a, what) => el('tr', {}, el('td', {}, a.name ?? a.email, el('div', { class: 'muted' }, a.email)), el('td', {}, ...what));
      const partnerLine = !others.length ? null : others.length === 1
        ? `1 partner account at ${dry.domain} already signs in here. ${joins.length ? 'Once the domain is active, this account joins straight away.' : 'This account does not join straight away. The table says why.'}`
        : `${others.length} partner accounts at ${dry.domain} already sign in here. `
          + (!joins.length ? 'None of them joins straight away. The table says why.'
            : joins.length === others.length ? 'Once the domain is active, they join straight away.'
              : `Once the domain is active, ${joins.length} of them join straight away.`);
      domainOut.replaceChildren(...[
        !dry.accounts.length ? el('p', { class: 'flush' }, `Nobody at ${dry.domain} signs in here yet. People join when they first sign in with a verified address there.`) : null,
        partnerLine ? el('p', { class: 'flush' }, partnerLine) : null,
        others.length ? dataTable(['Person', 'What happens'], others.map((a) => person(a, [
          a.joins ? 'Joins now' : a.later ? 'Joins later' : 'Does not join', a.reason ? el('div', { class: 'muted' }, a.reason) : null]))) : null,
        staff.length ? el('div', { class: 'stack domain-staff' },
          el('h4', { class: 'flush' }, `Already in this workspace as staff: will not join (${staff.length})`),
          el('p', { class: 'sub flush' }, 'They keep their access as it is. Joining a programme would limit them to its tools and assets, so they move only if you tick the box below.'),
          dataTable(['Person', 'Today'], staff.map((a) => person(a, ['Staff']))),
          el('label', { class: 'chk' }, moveBox, el('span', {}, `Also move ${staff.length === 1 ? 'this account' : `these ${staff.length} accounts`} into the programme as ${staff.length === 1 ? 'a partner' : 'partners'}`))) : null,
        el('p', { class: 'sub flush' }, 'Proved by DNS: you get a TXT record to publish, and the domain becomes active once Lolly Work finds the record. On your say-so: active now, and your name, the time and the reason go in Audit.'),
        field('Reason, if you add the domain on your say-so', domainReason),
        el('p', { class: 'programme-actions' }, viaDns, viaAdmin)].filter(Boolean));
    } catch (ex) { domainErr.textContent = ex.message; }
  };
  const domainsCard = el('div', { class: 'card stack' },
    headingWithTip('h2', 'Domains',
      'Anyone who signs in with a verified address at one of these domains joins this programme, and the company you choose. Public mail domains and your own domains cannot be added.'),
    domains.length ? el('div', { class: 'stack domain-list' }, ...domains.map(domainRow)) : el('p', { class: 'muted' }, 'No domains yet.'),
    el('details', { class: 'compose-section', open: domains.length ? null : 'true' },
      el('summary', {}, el('span', { class: 'section-h' }, 'Add a domain')),
      el('div', { class: 'stack' },
        el('div', { class: 'grant-fields' }, field('Domain', domainInput), field('Company', domainCompany), field('End date (optional)', domainEnds)),
        el('p', {}, el('button', { onclick: domainPreview }, 'Preview')), domainErr, domainOut)));

  // People, and adding many at once.
  const rows = [
    ...data.people.map((m) => el('tr', {}, el('td', {}, m.name), el('td', {}, m.email), el('td', {}, m.company?.name ?? '—'),
      el('td', {}, m.disabled ? el('span', { class: 'status revoked' }, 'Disabled') : 'Signs in',
        m.joinedThrough ? el('div', { class: 'muted' }, `Joined through ${m.joinedThrough}`) : null),
      el('td', {}, m.endsAt ? `Ends ${day(m.endsAt)}` : 'No end date'))),
    ...data.invited.map((m) => el('tr', {}, el('td', { class: 'muted' }, '—'), el('td', {}, m.email), el('td', {}, m.company?.name ?? '—'),
      el('td', {}, 'Invited, not signed in yet'),
      el('td', {}, m.endsAt ? `Ends ${day(m.endsAt)}` : 'No end date'))),
  ];
  const countLine = `${data.people.length} signed in, ${data.invited.length} invited`;
  const list = el('textarea', { rows: '5', spellcheck: 'false', 'aria-label': 'People to add',
    placeholder: 'ana@partner.example, Ana Silva, Acme Distribution, 2027-06-30\nbo@partner.example' });
  const out = el('div', { class: 'stack' });
  const addErr = errSpan();
  const statusLabel = { new: 'New, will be invited', existing: 'Signs in already, will be added', already: 'Already in, nothing to do', invalid: 'Cannot add', duplicate: 'Listed twice' };
  const resultLabel = { invited: 'Invited', added: 'Added', unchanged: 'Unchanged', skipped: 'Skipped', refused: 'Refused' };
  const rowTable = (rs, label) => dataTable(['Line', 'Email', 'Company', 'Ends', 'What happens'], rs.map((r) => el('tr', {},
    el('td', {}, String(r.line)), el('td', {}, r.email), el('td', {}, r.company ?? '—'), el('td', {}, r.endsAtIso ? day(r.endsAtIso) : '—'),
    el('td', {}, label(r), r.reason ? el('div', { class: 'muted' }, r.reason) : null))));
  const preview = async () => {
    addErr.textContent = ''; out.replaceChildren();
    try {
      const plan = await api(`/api/v1/programmes/${encodeURIComponent(p.id)}/people`, { method: 'POST', body: { text: list.value } });
      const doable = (plan.summary.new ?? 0) + (plan.summary.existing ?? 0);
      const confirm = el('button', { class: 'primary', disabled: doable ? null : 'disabled', onclick: async () => {
        confirm.disabled = true;
        try {
          const done = await api(`/api/v1/programmes/${encodeURIComponent(p.id)}/people`, { method: 'POST', body: { text: list.value, apply: true } });
          await programmePeople(p, host, done);
        } catch (ex) { addErr.textContent = ex.message; confirm.disabled = false; }
      } }, doable ? `Add ${doable} ${doable === 1 ? 'person' : 'people'}` : 'Nothing to add');
      out.replaceChildren(el('p', {}, `${plan.summary.new} new, ${plan.summary.existing} already signing in, ${plan.summary.already} already in, ${plan.summary.invalid + plan.summary.duplicate} cannot be added.`),
        rowTable(plan.rows, (r) => statusLabel[r.status] ?? r.status), el('p', {}, confirm));
    } catch (ex) { addErr.textContent = ex.message; }
  };
  // The result of the list just added, kept across the reload: one sign-in
  // message for everyone it invited (Work sends no email), then each row.
  if (lastResult) {
    const message = el('textarea', { rows: '4', readonly: 'readonly', 'aria-label': 'Sign-in message for everyone invited' });
    message.value = lastResult.message ?? '';
    out.replaceChildren(...[
      el('p', {}, el('strong', {}, 'Done.'), ` ${lastResult.rows.filter((r) => r.result === 'invited').length} invited, ${lastResult.rows.filter((r) => r.result === 'added').length} added.`),
      lastResult.message ? el('div', { class: 'stack' },
        el('p', { class: 'flush' }, 'Send everyone you invited this one message, by email or chat:'),
        message, el('p', {}, copyButton(() => message.value, 'Copy message')),
        el('p', { class: 'sub flush' }, 'Each person’s own invite link is in ', el('a', { href: '#/users' }, 'People'), ' → Invitations, if you would rather send them one by one.')) : null,
      rowTable(lastResult.rows, (r) => resultLabel[r.result] ?? r.result)].filter(Boolean));
  }
  const peopleCard = el('div', { class: 'card stack' },
    el('h2', {}, 'People ', el('span', { class: 'muted' }, countLine)),
    rows.length ? dataTable(['Name', 'Email', 'Company', 'Status', 'Access'], rows) : el('p', { class: 'muted' }, 'Nobody yet.'),
    el('details', { class: 'compose-section', open: rows.length && !lastResult ? null : 'true' },
      el('summary', {}, el('span', { class: 'section-h' }, 'Add people')),
      el('div', { class: 'stack' },
        headingWithTip('h3', 'Add people',
          'Paste a list or a CSV: one address per line, optionally followed by a name, a company and an end date (YYYY-MM-DD), separated by commas. You see what will happen before anything does, and adding the same list again changes nothing.'),
        list, el('p', {}, el('button', { onclick: preview }, 'Preview')), addErr, out)));

  // Ending the partnership (plans/82 M5): who, when, a notice before the end and
  // their projects; the dry run shows everything it ends, one table per kind.
  const endCard = p.endedAt ? null : endPartnershipCard(p, { companies: data.companies, domains, reload });

  // Provider folders (plans/82 M1 part 2c): one folder of a connected source,
  // and everything in it, for the whole programme or one company in it.
  const assetsText = (n) => `${n} ${n === 1 ? 'asset' : 'assets'}`;
  const folderName = (path) => path || 'All of it';
  const folderRow = (f) => {
    const rowErr = errSpan();
    const query = new URLSearchParams({ provider: f.provider.id, path: f.path, ...(f.company ? { company: f.company.id } : {}) });
    const remove = armConfirmButton({ class: 'danger' }, 'Remove', 'Really remove?', async (disarm) => {
      rowErr.textContent = '';
      try { await api(`/api/v1/programmes/${encodeURIComponent(p.id)}/folders?${query}`, { method: 'DELETE' }); toast(`Removed ${folderName(f.path)}`); reload(); }
      catch (ex) { rowErr.textContent = ex.message; disarm(); }
    });
    return el('tr', {},
      el('td', {}, el('div', {}, el('strong', {}, folderName(f.path)), el('div', { class: 'muted' }, f.provider.label))),
      el('td', {}, f.company ? f.company.name : `Everyone in ${p.name}`),
      el('td', {}, f.endsAt ? `Ends ${day(f.endsAt)}` : 'No end date'),
      el('td', {}, assetsText(f.assets)),
      el('td', {}, remove, rowErr));
  };
  const sources = folderData.providers ?? [];
  const sourceSel = el('select', { 'aria-label': 'Source' }, ...sources.map((s) => el('option', { value: s.id }, s.label)));
  const folderSel = el('select', { 'aria-label': 'Folder' });
  // Nothing is chosen at first, and "All of it" comes last: pressing the
  // button without looking must never give partners the whole source.
  // Option values: '' is no choice, 'whole' the whole source, 'path:<p>' a folder.
  const folderNote = el('p', { class: 'sub flush' });
  // Licences (plans/82 M4): how many files here record no licence, and a tick
  // that records the folder as the workspace's own in the same save.
  const canMark = (session?.console?.actions ?? []).includes('catalog.edit');
  const licenceNote = el('p', { class: 'sub flush' });
  const oursTick = el('input', { type: 'checkbox', 'aria-label': 'These files are ours' });
  const oursLabel = el('label', { class: 'chk', hidden: 'hidden' }, oursTick, el('span', {}, 'These files are ours: record a mark on the folder in the same save. Lolly does not check ownership.'));
  let coverageAsk = 0;
  const describeLicences = async (source, path) => {
    const ask = ++coverageAsk;
    licenceNote.textContent = ''; oursLabel.hidden = true; oursTick.checked = false;
    if (!source || path === null) return;
    const scope = path ? `folder:${source.id}/${path}` : `provider:${source.id}`;
    try {
      const c = await api(`/api/v1/catalog/rights/coverage?${new URLSearchParams({ scope })}`);
      if (ask !== coverageAsk) return;
      if (c.marked) { licenceNote.textContent = 'This folder is already marked as your own.'; return; }
      if (!c.unrecorded) return;
      licenceNote.textContent = `${c.unrecorded} of ${c.files} files here have no licence record and will not reach partners once the licence gate is on, until they are marked or their licence is recorded.`;
      oursLabel.hidden = !canMark;
    } catch { /* the count is a help, not a step */ }
  };
  const chosenPath = () => (folderSel.value === 'whole' ? '' : folderSel.value.startsWith('path:') ? folderSel.value.slice(5) : null);
  const describeChoice = () => {
    const source = sources.find((s) => s.id === sourceSel.value);
    const path = chosenPath();
    addFolder.disabled = path === null;
    void describeLicences(source, path);
    if (path === null || !source) { folderNote.textContent = ''; return; }
    const inside = source.folders.filter((f) => f.path && f.path !== path && (path === '' || f.path.startsWith(`${path}/`)));
    const names = inside.slice(0, 8).map((f) => `${f.path} (${f.assets})`);
    const more = inside.length > 8 ? `, and ${inside.length - 8} more folders` : '';
    folderNote.textContent = inside.length
      ? `This includes ${names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0]}${more}.`
      : '';
  };
  const fillFolders = () => {
    const source = sources.find((s) => s.id === sourceSel.value);
    const named = (source?.folders ?? []).filter((f) => f.path);
    const whole = (source?.folders ?? []).find((f) => !f.path);
    folderSel.replaceChildren(...(source && !source.synced
      ? [el('option', { value: '', disabled: 'disabled', selected: 'selected' }, 'Syncing: its folders appear when the first sync finishes')]
      : [el('option', { value: '', selected: 'selected' }, 'Choose a folder'),
        ...named.map((f) => el('option', { value: `path:${f.path}` }, `${f.path} (${assetsText(f.assets)})`)),
        ...(whole ? [el('option', { value: 'whole' }, `All of it (${assetsText(whole.assets)})`)] : [])]));
    describeChoice();
  };
  sourceSel.addEventListener('change', fillFolders);
  folderSel.addEventListener('change', describeChoice);
  const folderCompany = el('select', { 'aria-label': 'Who gets it' }, el('option', { value: '' }, `Everyone in ${p.name}`),
    ...data.companies.map((c) => el('option', { value: c.id }, c.name)));
  const folderEnds = el('input', { type: 'date', 'aria-label': 'End date' });
  const folderErr = errSpan();
  const addFolder = el('button', { class: 'primary', disabled: 'disabled', onclick: async () => {
    const path = chosenPath();
    if (path === null) return;
    folderErr.textContent = ''; addFolder.disabled = true;
    try {
      await api(`/api/v1/programmes/${encodeURIComponent(p.id)}/folders`, { method: 'PUT', body: {
        provider: sourceSel.value, path, ...(path === '' ? { whole: true } : {}),
        ...(folderCompany.value ? { company: folderCompany.value } : {}), ...(folderEnds.value ? { endsAt: folderEnds.value } : {}),
      } });
      if (oursTick.checked && !oursLabel.hidden) {
        await api('/api/v1/catalog/rights/marks', { method: 'PUT', body: { scope: path ? `folder:${sourceSel.value}/${path}` : `provider:${sourceSel.value}` } });
      }
      toast(`Added ${folderName(path)}${oursTick.checked && !oursLabel.hidden ? ', marked as your own' : ''}`); reload();
    } catch (ex) { folderErr.textContent = ex.message; addFolder.disabled = false; }
  } }, 'Give this folder');
  fillFolders();
  const foldersCard = el('div', { class: 'card stack' },
    headingWithTip('h2', 'Provider folders',
      `Give one folder of a connected source, and everything inside it, to ${p.name} or to one company in it. They get those files even when the source is otherwise for your own people, and nothing else from it.`),
    folderData.folders.length
      ? dataTable(['Folder', 'Who gets it', 'Access', 'Holds', { label: '', sort: false }], folderData.folders.map(folderRow))
      : el('p', { class: 'muted' }, 'No folders yet.'),
    sources.length
      ? el('details', { class: 'compose-section', open: folderData.folders.length ? null : 'true' },
          el('summary', {}, el('span', { class: 'section-h' }, 'Give a folder')),
          el('div', { class: 'stack' },
            el('div', { class: 'grant-fields' }, field('Source', sourceSel), field('Folder', folderSel), field('Who gets it', folderCompany), field('End date (optional)', folderEnds)),
            folderNote,
            licenceNote,
            oursLabel,
            el('p', {}, addFolder),
            folderErr))
      : el('p', { class: 'muted' }, 'No connected sources yet. Connect one under Catalog, then come back to give a folder.'));

  host.replaceChildren(...[companiesCard, foldersCard, domainsCard, peopleCard, endCard].filter(Boolean));
}
