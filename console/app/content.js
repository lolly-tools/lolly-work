/** Features, fleet, links, injectables and placements. */
import { dayBound, localDateValue } from '../lifecycle-dates.js';
import { api, el, fmt, toast, when } from './page.js';
import { armConfirmButton, dataTable, errSpan, field, headingWithTip, numCell, whenCell } from './table.js';
import { route } from '../app.js';
import { activityHeader, hbarChart, tile } from './charts.js';
import { searchSelect } from './people.js';
import { fleetChartRows, loadCatalogAssetIndex, shellColorOf } from './theme-tokens.js';
import { copyButton } from './users.js';
import { CATALOG_IMG_FORMATS, catalogPreviewUrl } from './catalog.js';

// ── injectables (plans/19) ────────────────────────────────────────────────────
// The governed rail that injects capability into the shell this deploy governs:
// tools, feature flags, typed catalog resources, and declarative UI chrome — all
// as DATA the shell renders, never code. Publish states facts (the kind envelope
// refuses a malformed payload here, not from a member's shell); the shell
// interprets. This panel publishes / lists / revokes; each kind has its own fields.
const INJECTABLE_FIELDS = {
  flag: [
    { name: 'flagId', label: 'Flag id', placeholder: 'a governable shell flag id' },
    { name: 'default', label: 'Default', type: 'select', options: ['on', 'off'] },
    { name: 'visibility', label: 'Toggle in member settings', type: 'select', options: ['show', 'hide'] },
  ],
  resource: [
    { name: 'resourceType', label: 'Resource type', placeholder: 'e.g. ratecard' },
    { name: 'assetId', label: 'Catalog asset id', placeholder: 'namespace/id of a served asset' },
  ],
  tool: [
    { name: 'toolId', label: 'Tool id', placeholder: 'lowercase slug' },
    { name: 'source', label: 'Source', type: 'select', options: ['catalog', 'url'] },
    { name: 'ref', label: 'URL (if source=url)', placeholder: 'https://…' },
  ],
  chrome: [
    { name: 'slot', label: 'Slot', type: 'select', options: ['banner', 'nav', 'panel'] },
    { name: 'tone', label: 'Tone', type: 'select', options: ['', 'info', 'warn', 'accent'] },
    { name: 'text', label: 'Text (plain, no markup)', placeholder: 'what the reader sees' },
    { name: 'linkLabel', label: 'Link label (optional)', placeholder: 'Learn more' },
    { name: 'linkHref', label: 'Link href (optional)', placeholder: '/status or https://…' },
  ],
};

export async function viewInjectables(main) {
  const { injectables, kinds } = await api('/api/v1/injectables');

  // ── publish form: pick a kind, then its declarative fields ──
  const idInput = el('input', { placeholder: 'permanent slug id' });
  const titleInput = el('input', { placeholder: 'human title' });
  const groupsInput = el('input', { value: '*', placeholder: '* or comma-separated groups' });
  const kindSel = el('select', { 'aria-label': 'Injectable kind' },
    ...kinds.map((k) => el('option', { value: k.kind }, `${k.label}${k.shellSupport === 'needs-seam' ? ' (needs shell seam)' : ''}`)));
  const fieldHost = el('div', { class: 'formrow' });
  const pubErr = errSpan();

  const controls = {}; // name → input element for the active kind
  function renderKindFields() {
    controls.__ = null; for (const k of Object.keys(controls)) delete controls[k];
    const defs = INJECTABLE_FIELDS[kindSel.value] ?? [];
    fieldHost.replaceChildren(...defs.map((d) => {
      const input = d.type === 'select'
        ? el('select', { 'aria-label': d.label }, ...d.options.map((o) => el('option', { value: o }, o || '(none)')))
        : el('input', { placeholder: d.placeholder ?? '' });
      controls[d.name] = input;
      return field(d.label, input);
    }));
  }
  kindSel.addEventListener('change', renderKindFields);
  renderKindFields();

  // Assemble the kind-specific declarative payload from the visible controls.
  function buildPayload() {
    const v = (n) => (controls[n]?.value ?? '').trim();
    switch (kindSel.value) {
      case 'flag': return { flagId: v('flagId'), default: v('default'), visibility: v('visibility') };
      case 'resource': return { resourceType: v('resourceType'), assetId: v('assetId') };
      case 'tool': return { toolId: v('toolId'), source: v('source'), ...(v('ref') ? { ref: v('ref') } : {}) };
      case 'chrome': return {
        slot: v('slot'), ...(v('tone') ? { tone: v('tone') } : {}), text: v('text'),
        ...(v('linkLabel') && v('linkHref') ? { link: { label: v('linkLabel'), href: v('linkHref') } } : {}),
      };
      default: return {};
    }
  }

  const publishBtn = el('button', { class: 'primary', onclick: async () => {
    pubErr.textContent = '';
    publishBtn.disabled = true;
    try {
      const groups = groupsInput.value.split(',').map((g) => g.trim()).filter(Boolean);
      await api('/api/v1/injectables', { method: 'POST', body: {
        id: idInput.value.trim(), kind: kindSel.value, title: titleInput.value.trim(),
        groups, payload: buildPayload(),
      } });
      toast(`Published ${idInput.value.trim()}`);
      route(); // whole-view refresh
    } catch (e) { pubErr.textContent = e.message; publishBtn.disabled = false; }
  } }, 'Publish');

  const publishCard = el('details', { class: 'card compose-section compose-card', open: injectables.length ? null : 'true' },
    el('summary', {}, 'Publish an injectable'),
    el('div', { class: 'stack' },
      headingWithTip('h2', 'Publish an injectable', 'The control plane distributes declarative data; the shell interprets it. A malformed payload is refused here.'),
      el('div', { class: 'formrow' }, field('Id', idInput), field('Title', titleInput), field('Groups', groupsInput), field('Kind', kindSel)),
      fieldHost,
      el('p', {}, publishBtn), pubErr));

  // ── listing + revoke ──
  const row = (r) => {
    const err = errSpan();
    const revokeBtn = armConfirmButton({ class: 'danger' }, 'Revoke', 'Really revoke?', async (disarm) => {
      revokeBtn.disabled = true;
      try { await api(`/api/v1/injectables/${encodeURIComponent(r.id)}`, { method: 'DELETE' }); toast(`Revoked ${r.id}`); route(); }
      catch (e) { err.textContent = e.message; revokeBtn.disabled = false; disarm(); }
    });
    const facts = Object.entries(r.facts ?? {}).map(([k, v]) => `${k}: ${v}`).join(' · ');
    return el('tr', {},
      el('td', {}, el('div', {}, r.title), el('div', { class: 'muted mono' }, r.id)),
      el('td', {}, r.kind),
      el('td', {}, el('span', { class: 'muted mono' }, facts)),
      el('td', {}, (r.groups ?? []).join(', ')),
      el('td', {}, el('span', { class: `status ${r.state === 'revoked' ? 'revoked' : 'live'}` }, r.state)),
      whenCell(r.updatedAt),
      el('td', {}, r.state === 'revoked' ? el('span', { class: 'muted' }, '—') : el('div', { class: 'lc-actions' }, revokeBtn), err));
  };

  const hdr = await activityHeader('Publishes, replacements and revocations per day.', [
    { key: 'a', label: 'Published', match: ['catalog.injectable.publish', 'catalog.injectable.replace'] },
    { key: 'b', label: 'Revoked', match: ['catalog.injectable.revoke'] },
  ]);
  main.append(
    headingWithTip('h1', 'App additions', 'Publish banners, resources and extra tools for selected groups. Connected apps receive changes on their next update.'),
    ...(hdr ? [hdr] : []),
    el('div', { class: 'card stack' },
      el('h2', {}, 'Published'),
      injectables.length
        ? dataTable(
            ['Injectable', 'Kind', { label: 'Facts', sort: false }, 'Groups', { label: 'State', sort: false }, { label: 'Updated', sort: 'date' }, { label: '', w: '1%', sort: false }],
            injectables.map(row), { sortable: true })
        : el('p', { class: 'empty' }, 'Nothing published yet. Use the form below to inject a tool, flag, resource or banner.')),
    publishCard,
  );
}

// Group rules (lolly plan 324 M2) set the same two settings for members of a
// named group, over the setting for everyone: one team can pilot a feature.
// When a person's groups disagree, Off wins over On and Hidden over Shown
// (server: policy/feature-flags.ts). A configured flag service (featureFlags.ofrep)
// decides the default of the flags it lists; these settings are its fallback.
export async function viewFeatureFlags(main) {
  const [catalogue, knownGroups] = await Promise.all([
    api('/api/v1/policy/flags'),
    // Suggestions only: the groups list needs grant.edit, which a delegated
    // brand group may not hold, and any group name can be typed instead.
    api('/api/v1/groups').then((r) => (r.groups ?? []).map((g) => g.name)).catch(() => []),
  ]);
  const list = el('div', { class: 'stack' });
  const serviceHost = el('div');
  const openRules = new Set(); // flag ids whose group rules stay open across re-renders
  const opt = (value, label, on) => el('option', { value, selected: on ? 'selected' : null }, label);

  function serviceCard(svc) {
    if (!svc) return null;
    const failing = !!svc.lastError && (!svc.lastSuccessAt || svc.lastError.at > svc.lastSuccessAt);
    const state = failing ? ['revoked', 'Not answering'] : svc.lastSuccessAt ? ['live', 'Answering'] : ['', 'Not asked yet'];
    return el('div', { class: 'card stack' },
      el('div', { class: 'list-bar' },
        headingWithTip('h2', 'Flag service',
          `${svc.origin} decides the default of ${svc.flags.length === 1 ? 'one flag' : `${svc.flags.length} flags`} through OpenFeature (OFREP). Whenever it does not answer, those flags follow the settings on this page. The toggle setting is always this page's.`),
        el('span', { class: `status ${state[0]}`.trim(), role: 'status' }, state[1])),
      el('dl', { class: 'verify-facts' },
        el('dt', {}, 'Requests'), el('dd', {}, fmt(svc.requests)),
        el('dt', {}, 'Fell back'), el('dd', {}, fmt(svc.errors)),
        el('dt', {}, 'Last answer'), el('dd', {}, when(svc.lastSuccessAt)),
        el('dt', {}, 'Last fallback'), el('dd', {}, svc.lastError ? `${when(svc.lastError.at)} (${svc.lastError.flag}: ${svc.lastError.reason.replace(/_/g, ' ')})` : 'None')));
  }

  function row(f) {
    const effectiveOn = f.default != null ? f.default === 'on' : f.builtinDefault;
    const hidden = f.visibility === 'hide';
    const serviceAi = f.id === 'ai';
    const rules = (f.groups ?? []).map((r) => ({ ...r }));
    const status = el('span', { class: 'muted', role: 'status', style: 'margin-left:auto;font-size:.85rem' });

    const defSel = el('select', { 'aria-label': `Default state for ${f.label}` },
      opt('inherit', `Inherit (${f.builtinDefault ? 'On' : 'Off'})`, f.default == null),
      opt('on', 'On', f.default === 'on'),
      opt('off', 'Off', f.default === 'off'));
    const visSel = el('select', { 'aria-label': `Toggle visibility for ${f.label}` },
      opt('show', 'Shown in profile', !hidden),
      opt('hide', 'Hidden', hidden));

    // One PUT carries the whole record, so the instance settings and the
    // group rules can never be saved half and half.
    async function save(nextRules = rules, focusAfter = null) {
      status.className = 'muted';
      status.textContent = 'Saving…';
      try {
        const body = { default: defSel.value === 'inherit' ? null : defSel.value, visibility: visSel.value };
        if (f.groupRules) body.groups = nextRules.map((r) => ({ group: r.group, default: r.default ?? null, visibility: r.visibility ?? null }));
        const res = await api(`/api/v1/policy/flags/${encodeURIComponent(f.id)}`, { method: 'PUT', body });
        toast(`Saved ${f.label}`);
        render(res.flags, res.flagService, focusAfter ? { flag: f.id, target: focusAfter } : null);
        return true;
      } catch (e) {
        status.className = 'form-err';
        status.textContent = e.status === 403 ? 'Not allowed' : `Error: ${e.message}`;
        return false;
      }
    }
    defSel.addEventListener('change', () => save());
    visSel.addEventListener('change', () => save());

    const control = (label, sel) => el('label', { class: 'stack', style: 'gap:4px;flex:0 1 13rem' },
      el('span', { class: 'muted', style: 'font-size:.8rem' }, label), sel);
    const everyone = rules.length ? 'Members with no group rule who haven’t chosen get' : 'Members who haven’t chosen get';
    const outcome = serviceAi
      ? (effectiveOn ? 'On is requested. The instance approval ceiling and capability list still apply. There is no personal override.' : 'Managed AI is disabled. There is no personal override.')
      : `${everyone} ${effectiveOn ? 'On' : 'Off'}${hidden ? ' and see no toggle.' : ' and can change this in their profile.'}`;

    return el('div', { class: 'card stack flag-card', 'data-flag': f.id },
      el('div', { class: 'flag-row' },
        el('div', { class: 'flag-name' }, headingWithTip('h2', f.label, [f.info, outcome].filter(Boolean)),
          f.flagService ? el('span', { class: 'chip' }, 'Flag service decides') : null, status),
        control(serviceAi ? 'Service switch' : 'Default state', defSel), serviceAi ? null : control('User toggle', visSel)),
      f.groupRules ? groupRules(f, rules, save) : null);
  }

  function groupRules(f, rules, save) {
    const ruleRow = (r, i) => {
      const def = el('select', { 'aria-label': `Default state for ${r.group}` },
        opt('inherit', 'Same as everyone', r.default == null), opt('on', 'On', r.default === 'on'), opt('off', 'Off', r.default === 'off'));
      const vis = el('select', { 'aria-label': `Toggle visibility for ${r.group}` },
        opt('inherit', 'Same as everyone', r.visibility == null), opt('show', 'Shown', r.visibility === 'show'), opt('hide', 'Hidden', r.visibility === 'hide'));
      const change = () => {
        const next = rules.map((x, j) => (j === i ? { group: x.group, default: def.value === 'inherit' ? null : def.value, visibility: vis.value === 'inherit' ? null : vis.value } : x));
        save(next);
      };
      def.addEventListener('change', change);
      vis.addEventListener('change', change);
      const remove = el('button', { type: 'button', class: 'danger', 'aria-label': `Remove the rule for ${r.group}`,
        onclick: () => save(rules.filter((_, j) => j !== i), 'summary') }, 'Remove');
      return el('tr', {},
        el('td', {}, el('span', { class: 'mono' }, r.group)),
        el('td', {}, def), el('td', {}, vis),
        el('td', {}, el('div', { class: 'lc-actions' }, remove)));
    };

    const taken = new Set(rules.map((r) => r.group));
    const groupBox = searchSelect(knownGroups.filter((g) => !taken.has(g)).map((g) => ({ value: g, label: g })),
      { placeholder: 'Group name', onchange: () => {} });
    const addDef = el('select', {}, opt('on', 'On', true), opt('off', 'Off', false), opt('inherit', 'Same as everyone', false));
    const addVis = el('select', {}, opt('inherit', 'Same as everyone', true), opt('show', 'Shown', false), opt('hide', 'Hidden', false));
    const addErr = errSpan();
    const form = el('form', { class: 'formrow', novalidate: 'true' },
      field('Group', groupBox.node), field('Default state', addDef), field('User toggle', addVis),
      el('div', { class: 'flag-groups-add' }, el('button', { type: 'submit' }, 'Add group rule')));
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      addErr.textContent = '';
      groupBox.input.removeAttribute('aria-invalid');
      const group = groupBox.input.value.trim();
      const problem = !group ? 'Enter a group name.'
        : taken.has(group) ? `${group} already has a rule. Change it in the table.`
          : addDef.value === 'inherit' && addVis.value === 'inherit' ? 'Choose a default state or a toggle setting for this group.' : '';
      if (problem) {
        addErr.textContent = problem;
        groupBox.input.setAttribute('aria-invalid', 'true');
        groupBox.input.focus();
        return;
      }
      const ok = await save([...rules, { group, default: addDef.value === 'inherit' ? null : addDef.value, visibility: addVis.value === 'inherit' ? null : addVis.value }], 'input');
      if (!ok) addErr.textContent = 'The rule was not saved.';
    });

    const details = el('details', { class: 'compose-section flag-groups', open: rules.length || openRules.has(f.id) ? 'true' : null },
      el('summary', {}, el('h3', { class: 'section-h' }, 'Group rules'), rules.length ? el('span', { class: 'chip' }, String(rules.length)) : null),
      rules.length
        ? dataTable(['Group', 'Default state', 'User toggle', { label: '', w: '1%', sort: false }], rules.map(ruleRow),
          { sortable: false, filter: false, paginate: false, csv: false })
        : el('p', { class: 'empty' }, 'No group rules yet. Every member follows the default state and user toggle for everyone.'),
      form, addErr);
    details.addEventListener('toggle', () => { if (details.open) openRules.add(f.id); else openRules.delete(f.id); });
    return details;
  }

  function render(next, svc, focus = null) {
    serviceHost.replaceChildren(...[serviceCard(svc)].filter(Boolean));
    list.replaceChildren(...next.map(row));
    if (!focus) return;
    const card = [...list.children].find((c) => c.dataset.flag === focus.flag);
    const target = focus.target === 'input' ? card?.querySelector('.flag-groups form input') : card?.querySelector('.flag-groups > summary');
    target?.focus();
  }

  const hdr = await activityHeader('Flag governance edits per day.', [
    { key: 'a', label: 'Edits', match: ['policy.flag.edit'] },
  ]);
  main.replaceChildren(
    headingWithTip('h1', 'Feature flags', [
      'Set each feature’s default and whether people see its toggle. A hidden toggle keeps its default. Changes reach connected apps on their next poll.',
      'A group rule wins over the setting for everyone. When a member’s groups disagree, Off wins over On and Hidden wins over Shown.',
    ]),
    ...(hdr ? [hdr] : []),
    serviceHost,
    list);
  render(catalogue.flags, catalogue.flagService);
}

// Numeric dotted-version compare for the fleet floor — same semantics as the
// server's inbox targeting (inbox/target.ts compareVersions).
function vcmp(a, b) {
  const pa = String(a).split('.').map(Number), pb = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

export async function viewFleet(main) {
  const [{ clients, engineVersion, minEngine }, { installs }, { pending }, { pack }] = await Promise.all([
    api('/api/v1/fleet'), api('/api/v1/fleet/installs'),
    api('/api/v1/auth/device/pending').catch(() => ({ pending: [] })),
    api('/api/v1/instance-pack').catch(() => ({ pack: null })),
  ]);
  const belowFloor = (engine) => Boolean(minEngine && engine && vcmp(engine, minEngine) < 0);
  const totalReq = clients.reduce((a, c) => a + c.count, 0);
  const shells = new Set(clients.map((c) => c.info.shell)).size;
  const engines = new Set(clients.map((c) => c.info.engine).filter(Boolean)).size;
  const lastSeen = clients.map((c) => c.lastSeenAt).filter(Boolean).sort().at(-1);
  const hdr = await activityHeader('Sign-ins and guest sessions per day.', [
    { key: 'a', label: 'Sign-ins', match: ['auth.login'] },
    { key: 'b', label: 'Guest sessions', match: ['guest.admit'] },
  ]);
  main.append(
    headingWithTip('h1', 'Connected apps', 'Which Lolly versions are talking to this deployment. Publish checks and upgrade nudges start here.'),
    ...(hdr ? [hdr] : []),
    el('div', { class: 'grid tiles' },
      tile('Client versions seen', fmt(clients.length)),
      tile('Distinct shells', fmt(shells)),
      tile('Engine versions', fmt(engines)),
      // What THIS deploy serves (the vendored pin): the fixed point the field
      // histogram drifts against, visible without leaving the page.
      tile('Engine served here', engineVersion || '—'),
      ...(minEngine ? [tile('Minimum engine', minEngine)] : []),
      tile('Requests seen', fmt(totalReq)),
      tile('Last seen', clients.length ? when(lastSeen) : '—'),
    ),
    connectCard(),
    ...nudgeCard(),
    ...deviceCodesCard(),
    el('div', { class: 'card' },
      el('h2', {}, 'Requests by client version'),
      hbarChart(fleetChartRows(clients), { colorOf: shellColorOf, empty: 'No shells have connected yet.' })),
    el('div', { class: 'card stack' },
      el('h2', {}, 'Connected clients'),
      dataTable(
        ['Shell', 'Engine', 'Platform', { label: 'Requests', num: true }, { label: 'Last seen', sort: 'date' }],
        clients.map((c) => el('tr', {},
          el('td', {}, el('span', { class: 'chip-side' },
            el('span', { class: 'chip' }, c.info.shell),
            c.info.shellVersion ? el('span', { class: 'sec' }, `v${c.info.shellVersion}`) : null)),
          el('td', {}, c.info.engine ?? '—', belowFloor(c.info.engine) ? el('span', { class: 'chip', style: 'margin-left:6px' }, 'below floor') : null),
          el('td', {}, c.info.platform ?? '—'),
          numCell(c.count),
          whenCell(c.lastSeenAt))), { sortable: true, filter: true })),
    // The install registry (plans/34 wave 3): devices that spoke `install/<id>`
    // while signed in. Everything here is bookkeeping under the enrollment
    // covenant — rename and forget touch the row, never the device, and a
    // forgotten install re-registers on its next signed-in use.
    el('div', { class: 'card stack' },
      headingWithTip('h2', 'Installs',
        'Devices registered while signed in. A row refreshes when the person uses the instance. A forgotten device registers again on its next signed-in use.'),
      installs.length
        ? dataTable(
            ['Name', 'Shell', 'Engine', 'Platform', 'Last used by', { label: 'Last seen', sort: 'date' }, ''],
            installs.map((i) => installRow(i)), { sortable: true, filter: true })
        : el('p', { class: 'empty' }, 'No device has registered yet. A device registers itself the first time someone uses this deployment while signed in.')),
  );

  function installRow(i) {
    const err = errSpan();
    const nameInput = el('input', { value: i.name ?? '', placeholder: 'unnamed', 'aria-label': `Name for install ${i.installId}` });
    const saveBtn = el('button', { onclick: async () => {
      err.textContent = '';
      saveBtn.disabled = true;
      try {
        await api(`/api/v1/fleet/installs/${encodeURIComponent(i.installId)}`, { method: 'PATCH', body: { name: nameInput.value.trim() || null } });
        toast('Install named');
        route();
      } catch (e) { err.textContent = e.message; saveBtn.disabled = false; }
    } }, 'Save');
    const forgetBtn = armConfirmButton({ class: 'danger' }, 'Forget', 'Really forget?', async (disarm) => {
      forgetBtn.disabled = true;
      try { await api(`/api/v1/fleet/installs/${encodeURIComponent(i.installId)}`, { method: 'DELETE' }); toast(`Forgot ${i.installId}`); route(); }
      catch (e) { err.textContent = e.message; forgetBtn.disabled = false; disarm(); }
    });
    return el('tr', {},
      el('td', {}, el('div', { class: 'lc-actions' }, nameInput, saveBtn), el('div', { class: 'muted mono' }, i.installId)),
      el('td', {}, el('span', { class: 'chip-side' },
        el('span', { class: 'chip' }, i.info.shell),
        i.info.shellVersion ? el('span', { class: 'sec' }, `v${i.info.shellVersion}`) : null)),
      el('td', {}, i.info.engine ?? '—', belowFloor(i.info.engine) ? el('span', { class: 'chip', style: 'margin-left:6px' }, 'below floor') : null),
      el('td', {}, i.info.platform ?? '—'),
      el('td', {}, i.userName ?? '—'),
      whenCell(i.lastSeenAt),
      el('td', {}, el('div', { class: 'lc-actions' }, forgetBtn), err));
  }

  // Connect apps (plans/34 wave 2): the three routes into this instance in
  // friction order, and the hosted `.lolly` pack. The pack is CUT by the OSS
  // builder (the tool that owns the signed format) and only HOSTED here —
  // upload verifies it points at this deployment before anything is stored.
  function connectCard() {
    const origin = location.origin;
    const err = errSpan();
    const manifestRow = el('div', { class: 'lc-actions' },
      el('span', { class: 'mono muted' }, `${origin}/api/v1/instance`),
      copyButton(() => `${origin}/api/v1/instance`, 'Copy'));
    const fileInput = el('input', { type: 'file', accept: '.lolly', 'aria-label': 'Instance pack file' });
    const uploadBtn = el('button', { onclick: async () => {
      const file = fileInput.files?.[0];
      if (!file) { err.textContent = 'Pick a .lolly file first.'; return; }
      err.textContent = '';
      uploadBtn.disabled = true;
      try {
        const res = await fetch('/api/v1/instance-pack', { method: 'PUT', body: file });
        if (!res.ok) throw new Error((await res.json().catch(() => null))?.error?.message ?? `upload refused (${res.status})`);
        toast('Instance pack hosted');
        route();
      } catch (e) { err.textContent = e.message; uploadBtn.disabled = false; }
    } }, pack ? 'Replace pack' : 'Host pack');
    const removeBtn = pack ? armConfirmButton({ class: 'danger' }, 'Stop offering download', 'Stop this download?', async (disarm) => {
      removeBtn.disabled = true;
      try { await api('/api/v1/instance-pack', { method: 'DELETE' }); toast('Connect download stopped; mounted catalogue retained'); route(); }
      catch (e) { err.textContent = e.message; removeBtn.disabled = false; disarm(); }
    }) : null;
    return el('div', { class: 'card stack' },
      headingWithTip('h2', 'Connect apps', [
        'A Lolly app connects by importing the signed instance pack (zero typing), or by entering this deployment’s URL on the first-run instance sheet. The manifest below is what a fresh app reads first.',
        'Stopping this download persists across restart. The mounted catalogue, saved work and previously downloaded copies remain.',
      ]),
      manifestRow,
      pack
        ? el('p', {},
            el('span', { class: pack.signed ? 'status live' : 'status revoked' }, pack.signed ? 'signed' : 'not signed'),
            ' ', pack.name ?? 'pack', pack.version ? ` v${pack.version}` : '', ` · ${fmt(Math.round(pack.size / 1024))} KB · `,
            el('a', { href: '/connect/pack.lolly' }, 'download'), ' · ',
            el('span', { class: 'mono muted' }, `${origin}/connect/pack.lolly`), ' ',
            copyButton(() => `${origin}/connect/pack.lolly`, 'Copy'))
        : el('p', { class: 'muted' },
            'No connection pack is hosted yet. A pack lets a Lolly app connect to this deployment without anyone typing a URL. Build one with the Lolly pack builder, pointing it at this deployment, then upload it below. Only an owner can host a pack, and the exact command is in Docs under Operations.'),
      el('div', { class: 'lc-actions' }, fileInput, uploadBtn, removeBtn),
      err);
  }

  // Pending device sign-in codes (plans/34 wave 4) — the refuse-a-surprise
  // surface. An admin can DENY a code they don't recognise; approval is
  // deliberately absent here, because approving binds the approver's own
  // identity and lives only on /activate with the code typed by its person.
  function deviceCodesCard() {
    if (!pending.length) return [];
    const row = (p) => {
      const err = errSpan();
      const denyBtn = armConfirmButton({ class: 'danger' }, 'Deny', 'Really deny?', async (disarm) => {
        denyBtn.disabled = true;
        try { await api('/api/v1/auth/device/deny', { method: 'POST', body: { userCode: p.userCode } }); toast(`Denied ${p.userCode}`); route(); }
        catch (e) { err.textContent = e.message; denyBtn.disabled = false; disarm(); }
      });
      return el('tr', {},
        el('td', {}, el('span', { class: 'mono' }, p.userCode)),
        el('td', {}, el('span', { class: 'muted mono' }, p.clientTag ?? '—')),
        whenCell(p.createdAt),
        el('td', {}, el('div', { class: 'lc-actions' }, denyBtn), err));
    };
    return [el('div', { class: 'card stack' },
      headingWithTip('h2', 'Pending device sign-ins',
        'Codes waiting for a person to confirm at /activate. Deny anything you don’t recognise. Only the person signing in can approve, on the activate page.'),
      dataTable(['Code', 'Client', { label: 'Requested', sort: 'date' }, ''], pending.map(row), {})),
    ];
  }

  // The version-floor nudge (plans/34 wave 5): a statement plus an offer, never
  // a gate. The button sends an ordinary targeted message through the ordinary
  // message path (message.send, audited) — the shells render it as the same
  // inbox banner any announcement uses. Nothing is blocked or force-upgraded.
  function nudgeCard() {
    if (!minEngine) return [];
    const below = clients.filter((c) => belowFloor(c.info.engine));
    if (!below.length) return [];
    const belowInstalls = installs.filter((i) => belowFloor(i.info.engine)).length;
    const highestBelow = below.map((c) => c.info.engine).sort(vcmp).at(-1);
    const err = errSpan();
    const titleInput = el('input', { value: `Please update Lolly (engine ${minEngine}+)` });
    const bodyInput = el('textarea', { rows: '3' }, `This deployment asks for engine ${minEngine} or newer. Update from wherever you installed Lolly.`);
    const sendBtn = el('button', { class: 'primary', onclick: async () => {
      err.textContent = '';
      sendBtn.disabled = true;
      try {
        await api('/api/v1/messages', { method: 'POST', body: {
          kind: 'upgrade', severity: 'action',
          audience: { maxEngine: highestBelow },
          title: titleInput.value.trim(), body: bodyInput.value.trim(),
        } });
        toast('Upgrade nudge sent');
        route();
      } catch (e) { err.textContent = e.message; sendBtn.disabled = false; }
    } }, 'Send the nudge');
    return [el('div', { class: 'card stack' },
      el('h2', {}, 'Running an older engine'),
      el('p', { class: 'muted', style: 'margin-top:-4px' },
        `${below.length} client ${below.length === 1 ? 'bucket' : 'buckets'} (${belowInstalls} registered ${belowInstalls === 1 ? 'install' : 'installs'}) run engines below ${minEngine}. The nudge targets engines up to ${highestBelow} — an inbox banner, not a gate.`),
      el('div', { class: 'formrow' }, field('Title', titleInput), field('Body', bodyInput)),
      el('p', {}, sendBtn), err)];
  }
}

// A room's member as name + role, the same chip-side pattern the Fleet table
// uses for "shell + version" — the role is the small set of two values (chip),
// the name is the identifying text beside it (sec). Hover shows when they
// joined; nothing here is a table column of its own (the room roster can run
// to WRITER_CAP + observers, and a per-member row would defeat "one row per
// room").
function memberChip(m) {
  return el('span', { class: 'chip-side', title: `joined ${when(new Date(m.joinedAt).toISOString())}` },
    el('span', { class: 'chip' }, m.role),
    el('span', { class: 'sec' }, m.name));
}

export async function viewRooms(main) {
  await renderRooms(main);
}

async function renderRooms(main) {
  const { rooms } = await api('/api/v1/collab/rooms');

  const hdr = await activityHeader('Room joins, invites and write-backs per day.', [
    { key: 'a', label: 'Joins', match: ['collab.join'] },
    { key: 'b', label: 'Invites', match: ['collab.invite'] },
    { key: 'c', label: 'Write-backs', match: ['collab.quiesce'] },
  ]);
  main.replaceChildren(
    headingWithTip('h1', 'Live rooms', 'Who is collaborating right now, and whether they can write. This view receives display names and counts only.'),
    ...(hdr ? [hdr] : []),
    el('p', {}, el('button', { onclick: () => renderRooms(main) }, 'Refresh')),
    el('div', { class: 'card stack' },
      rooms.length
        ? dataTable(
            ['Session', 'Tool', 'Members', { label: 'Edits', num: true }, { label: 'Started', sort: 'date' }],
            rooms.map((r) => el('tr', {},
              el('td', r.sessionLabel ? { title: r.sessionId } : { class: 'mono', title: r.sessionId }, r.sessionLabel || r.sessionId),
              el('td', {}, el('span', { class: 'chip' }, r.toolId)),
              el('td', {}, el('span', { class: 'chips' }, ...r.members.map(memberChip))),
              numCell(r.opsApplied),
              whenCell(new Date(r.startedAt).toISOString()))))
        : el('p', { class: 'empty' }, 'No one is collaborating live right now. A room appears here the moment a second person joins a shared session.')));
}

function linkRow(l) {
  const err = errSpan();
  // Revoking kills live guest sessions immediately — two-click arm/confirm like
  // every other destructive row action (was a single-click revoke).
  const revokeBtn = l.status === 'live'
    ? armConfirmButton({ class: 'danger' }, 'Revoke', 'Really revoke?', async (disarm) => {
        err.textContent = '';
        revokeBtn.disabled = true;
        try { await api(`/api/v1/links/${l.id}/revoke`, { method: 'POST' }); toast('Link revoked'); route(); }
        catch (e) { err.textContent = e.message; revokeBtn.disabled = false; disarm(); }
      })
    : null;
  // The full signed URL travels with every link now — show it (mono, truncated,
  // full value on hover) with a one-click copy that shares the Contractors copy.
  const copy = copyButton(() => l.url, 'Copy');
  return el('tr', {},
    el('td', {}, el('span', { class: 'chip' }, l.kind)),
    el('td', {}, l.target.toolId ?? l.target.assetId ?? (l.target.collectionId ? `collection: ${l.target.collectionId}` : null) ?? l.target.sessionId ?? '—', l.protected ? [' ', el('span', { class: 'chip', title: 'Opening this link needs a password' }, 'password')] : null),
    el('td', { class: 'mono url-cell', title: l.url }, l.url),
    el('td', {}, el('span', { class: `status ${l.status}` }, l.status)),
    whenCell(l.expiresAt),
    el('td', { class: 'mono', title: l.id }, l.id),
    el('td', {}, el('div', { class: 'lc-actions' }, copy, revokeBtn), err));
}

export async function viewLinks(main) {
  const { links } = await api('/api/v1/links?all=1');
  const hdr = await activityHeader('Minted and revoked per day, across every link kind.', [
    { key: 'a', label: 'Minted', match: ['link.create'] },
    { key: 'b', label: 'Revoked', match: ['link.revoke'] },
  ]);
  main.replaceChildren(
    headingWithTip('h1', 'Share links', 'Every share, embed, download and guest link from this deployment. Revoking a link ends it at once, with any live guest session.'),
    ...(hdr ? [hdr] : []),
    el('div', { class: 'card' },
      el('h2', {}, 'Minted links'),
      links.length
        ? dataTable(['Kind', 'Target', { label: 'URL', w: '240px', sort: false }, 'Status', { label: 'Expires', sort: 'date' }, { label: 'Id', w: '150px', sort: false }, { label: 'Actions', w: '1%', sort: false }], links.map(linkRow), { sortable: true, filter: true })
        : el('p', { class: 'empty' }, 'No links yet. Links minted from the shells and the API will appear here.')),
  );
}

// ── placements: one public address per piece ────────────────────────────────
const PLACEMENT_WORD = { live: 'Live', ended: 'Ended', withdrawn: 'Withdrawn' };

export async function viewPlacements(main) {
  const [{ placements }, index] = await Promise.all([api('/api/v1/placements'), loadCatalogAssetIndex()]);
  const pictures = (index.assets ?? []).filter((a) => catalogPreviewUrl(a) && (a.formats ?? []).some((f) => CATALOG_IMG_FORMATS.has(String(f?.format ?? '').toLowerCase().split('@')[0])));
  const nameOf = new Map((index.assets ?? []).map((a) => [a.id, a.name ?? a.id]));
  const host = el('div', {});
  const open = (p) => openPlacement(host, p, pictures, nameOf);
  const row = (p) => el('li', { class: 'placement-row', 'data-text': `${p.name} ${nameOf.get(p.assetId) ?? p.assetId} ${p.sites.map((s) => s.host).join(' ')}`.toLowerCase() },
    // `preview` keeps the console's own pictures out of the totals.
    el('img', { class: 'placement-thumb', src: `/p/${p.id}?preview=${p.revision}`, alt: '', loading: 'lazy' }),
    el('div', { class: 'placement-text' }, el('strong', {}, p.name),
      el('span', { class: 'sec' }, el('span', { class: `status ${p.state === 'live' ? 'live' : 'expired'}` }, PLACEMENT_WORD[p.state]),
        p.loads ? el('span', {}, `${fmt(p.loads)} load${p.loads === 1 ? '' : 's'}`) : null,
        p.sites.length ? el('span', {}, p.sites.length === 1 ? p.sites[0].host : `${p.sites.length} sites`) : null,
        p.endsAt && p.state === 'live' ? el('span', {}, `Ends ${new Date(p.endsAt).toLocaleDateString(undefined, { dateStyle: 'medium' })}`) : null)),
    el('div', { class: 'lc-actions' }, copyButton(() => p.embed, 'Copy embed'),
      el('button', { 'aria-label': `Edit ${p.name}`, onclick: () => open(p) }, 'Edit')));
  const list = el('ul', { class: 'placement-list' }, ...placements.map(row));
  const find = placements.length > 10 ? el('input', { type: 'search', placeholder: 'Find a placement', 'aria-label': 'Find a placement', oninput: () => {
    for (const item of list.children) item.hidden = !item.dataset.text.includes(find.value.trim().toLowerCase());
  } }) : null;
  main.replaceChildren(
    headingWithTip('h1', 'Placements', 'A public address that always shows the current approved version of a piece. Changes show within a minute.'),
    el('div', { class: 'placement-bar' }, el('button', { class: 'primary', onclick: () => open(null) }, 'New placement'), find),
    placements.length ? list : el('p', { class: 'empty' }, 'No placements yet.'),
    host);
}

function openPlacement(host, p, pictures, nameOf) {
  const opener = document.activeElement;
  const err = errSpan();
  const label = (id) => `${nameOf.get(id) ?? id} (${id})`;
  const options = pictures.map((a) => ({ value: a.id, label: label(a.id) }));
  const known = new Set(options.map((o) => o.value));
  for (const id of [p?.assetId, p?.replacementAssetId]) if (id && !known.has(id)) { known.add(id); options.push({ value: id, label: label(id) }); }
  let assetId = p?.assetId ?? '', replacement = p?.replacementAssetId ?? '';
  const preview = el('img', { class: 'placement-preview', alt: '' });
  const show = () => {
    const url = catalogPreviewUrl(pictures.find((a) => a.id === assetId));
    preview.hidden = !url;
    if (url) preview.src = url;
  };
  const piece = searchSelect(options, { placeholder: 'Find a piece', value: assetId, strict: true, onchange: (v) => { assetId = v; show(); } });
  const fallback = searchSelect(options, { placeholder: 'A plain notice', value: replacement, strict: true, onchange: (v) => { replacement = v; } });
  const name = el('input', { value: p?.name ?? '', maxlength: '120' });
  const alt = el('textarea', { rows: '2', maxlength: '1000' });
  alt.value = p?.alt ?? '';
  const ends = el('input', { type: 'date', value: localDateValue(p?.endsAt) });
  show();

  const dialog = el('dialog', { class: 'detail-sheet placement-sheet', 'aria-label': p ? p.name : 'New placement' });
  const close = () => {
    window.removeEventListener('hashchange', close);
    if (dialog.open) dialog.close();
    dialog.remove();
    if (opener?.isConnected) opener.focus();
  };
  const send = async (button, body, said) => {
    err.textContent = '';
    button.disabled = true;
    try {
      await api(p ? `/api/v1/placements/${p.id}` : '/api/v1/placements', { method: p ? 'PATCH' : 'POST', body: { ...body, ...(p ? { revision: p.revision } : {}) } });
      close(); toast(said); route();
    } catch (e) { err.textContent = e.message; button.disabled = false; }
  };
  const saveBtn = el('button', { class: 'primary', type: 'button', onclick: () => {
    // Text that names no piece is not a choice; an emptied box is.
    if (piece.input.value.trim() !== (assetId ? label(assetId) : '')) { err.textContent = 'Choose a piece from the list.'; piece.input.focus(); return; }
    if (fallback.input.value.trim() !== (replacement ? label(replacement) : '')) { err.textContent = 'Choose a replacement from the list.'; fallback.input.focus(); return; }
    if (!name.value.trim() || !assetId) { err.textContent = 'Give the placement a name and a piece.'; (name.value.trim() ? piece.input : name).focus(); return; }
    const endsAt = ends.value === localDateValue(p?.endsAt) ? p?.endsAt ?? null : dayBound(ends.value, 'end');
    void send(saveBtn, { name: name.value.trim(), assetId, alt: alt.value.trim(), endsAt, replacementAssetId: replacement || null }, 'Placement saved');
  } }, 'Save');
  const stateBtn = !p ? null : p.state === 'withdrawn'
    ? el('button', { type: 'button', onclick: () => send(stateBtn, { withdrawn: false }, 'Placement restored') }, 'Restore')
    : armConfirmButton({ type: 'button' }, 'Withdraw', 'Really withdraw?', () => send(stateBtn, { withdrawn: true }, 'Placement withdrawn'));
  dialog.addEventListener('cancel', (event) => { event.preventDefault(); close(); });
  dialog.addEventListener('click', (event) => { if (event.target === dialog) close(); });
  dialog.append(
    el('div', { class: 'account-header' }, el('div', { class: 'account-title' }, el('h2', { class: 'flush' }, p ? p.name : 'New placement')),
      el('button', { type: 'button', onclick: close }, 'Close')),
    el('div', { class: 'account-content' }, el('div', { class: 'stack' },
      preview,
      field('Name', name), field('Piece', piece.node),
      field('Alt text', alt, 'What the picture shows, for people who cannot see it. Leave this empty for decoration.'),
      field('Ends', ends),
      field('After that, show', fallback.node),
      p ? el('div', { class: 'lc-actions' }, copyButton(() => p.url, 'Copy address')) : null,
      p?.sites.length ? el('div', {}, el('h3', {}, 'Used on'),
        el('dl', { class: 'placement-sites' }, ...p.sites.flatMap((s) => [el('dt', {}, s.host), el('dd', {}, fmt(s.loads))]))) : null)),
    el('div', { class: 'account-footer' }, stateBtn ?? el('span', {}), el('div', { class: 'account-footer-actions' }, err, saveBtn)));
  host.replaceChildren(dialog);
  window.addEventListener('hashchange', close);
  dialog.showModal();
  (p ? piece.input : name).focus();
}
