/** Grants and preview as a group. */
import { renderPolicyImpactPanel } from '../operator-confidence.js';
import { armConfirmButton, dataTable, errSpan, field, headingWithTip, nextFieldSeq } from './table.js';
import { api, companyGroupNames, el, groupLabel, noteGroups, programmeGroupNames, scrollIntoViewMotionSafe, toast } from './page.js';
import { navIcon, route } from '../app.js';
import { activityHeader } from './charts.js';
import { showValue } from './tools.js';

// ── grants (plans/03) ───────────────────────────────────────────────────────
// Fine-grained RBAC under the role defaults: deny-wins, then allow, then role.
// This is how a deny turns marketing into "request approval" members, and how
// policy.edit reaches a brand team without the admin role.

const KNOWN_ACTIONS = [
  'catalog.read', 'catalog.submit', 'catalog.submit.direct', 'catalog.publish', 'catalog.expire',
  'catalog.provider.read', 'catalog.provider.manage', 'catalog.provider.credential',
  'tool.use', 'session.view', 'session.create', 'session.edit', 'session.delete', 'session.share',
  'project.create', 'project.manage', 'project.archive',
  'export.download', 'export.request', 'export.server',
  'link.create', 'link.create-guest', 'link.revoke',
  'approval.act', 'approval.assign', 'message.send',
  'telemetry.view', 'fleet.view', 'audit.export',
  'policy.edit', 'grant.edit', 'user.invite', 'instance.config', 'programme.manage', 'programme.contain',
];

function grantRow(g) {
  const err = errSpan();
  const delBtn = armConfirmButton({ class: 'danger' }, 'Delete', 'Really delete?', async (disarm) => {
    err.textContent = '';
    delBtn.disabled = true;
    try {
      await api('/api/v1/grants', { method: 'DELETE', body: g });
      route();
    } catch (e) { err.textContent = e.message; delBtn.disabled = false; disarm(); }
  });
  return el('tr', {},
    el('td', {}, el('span', { class: 'mono' }, g.principal),
      programmeGroupNames.has(g.principal.replace(/^group:/, '')) ? el('div', { class: 'muted' }, groupLabel(g.principal.replace(/^group:/, ''))) : null),
    el('td', { class: 'mono' }, g.action),
    el('td', {}, el('span', { class: 'mono' }, g.resource),
      g.neverMatches ? el('p', { class: 'form-err flush' }, `Never matches. ${g.neverMatches} Delete it and add a rule that can apply.`) : null),
    el('td', {}, el('span', { class: `status ${g.effect === 'allow' ? 'live' : 'revoked'}` }, g.effect)),
    el('td', {}, delBtn, err));
}

export async function viewGrants(main) {
  const { grants } = await api('/api/v1/grants');
  await api('/api/v1/programmes').catch(() => null); // names for programme groups, best-effort
  const sorted = [...grants].sort((a, b) =>
    a.principal.localeCompare(b.principal) || a.action.localeCompare(b.action));

  const kindSel = el('select', {},
    el('option', { value: 'group' }, 'Group'),
    el('option', { value: 'user' }, 'Person'),
    el('option', { value: '*' }, 'Everyone'));
  const nameInput = el('input', { placeholder: 'marketing' });
  const actionInput = el('input', { list: 'grant-actions', placeholder: 'export.download' });
  const datalist = el('datalist', { id: 'grant-actions' }, ...KNOWN_ACTIONS.map((a) => el('option', { value: a })));
  const resourceInput = el('input', { value: '*', placeholder: '* or tool:<id>' });
  const effectSel = el('select', {}, el('option', { value: 'deny' }, 'Deny permission'), el('option', { value: 'allow' }, 'Allow permission'));
  const err = errSpan();
  err.id = `grant-error-${nextFieldSeq()}`;
  for (const input of [nameInput, actionInput, resourceInput]) input.setAttribute('aria-describedby', err.id);
  const nameField = field('Group name', nameInput);
  const targetHelp = el('p', { class: 'sub flush' }, 'Use the exact group name.');
  nameField.append(targetHelp);
  const preview = el('div', { class: 'grant-preview' });
  const updatePreview = () => {
    const target = kindSel.value === '*' ? 'everyone' : `${kindSel.value === 'user' ? 'person' : 'group'} ${nameInput.value.trim() || '…'}`;
    preview.replaceChildren(el('span', { class: 'muted' }, 'New rule'),
      el('p', { class: 'flush' }, el('strong', {}, effectSel.value === 'deny' ? 'Deny ' : 'Allow '),
        el('span', { class: 'mono' }, actionInput.value.trim() || 'permission…'), ` for ${target}`, ', on ',
        el('span', { class: 'mono' }, resourceInput.value.trim() || '*'), '.'));
  };
  kindSel.onchange = () => {
    nameInput.disabled = kindSel.value === '*'; nameField.hidden = kindSel.value === '*';
    nameField.querySelector('label').textContent = kindSel.value === 'user' ? 'Account ID' : 'Group name';
    nameInput.placeholder = kindSel.value === 'user' ? 'usr_…' : 'marketing';
    targetHelp.textContent = kindSel.value === 'user' ? 'Copy the account ID from the person’s profile in People.' : 'Use the exact group name.';
    updatePreview();
  };
  for (const control of [nameInput, actionInput, resourceInput, effectSel]) control.addEventListener('input', () => {
    control.removeAttribute('aria-invalid'); err.textContent = ''; updatePreview();
  });
  updatePreview();
  const invalid = (control, message) => { err.textContent = message; control.setAttribute('aria-invalid', 'true'); control.focus(); };
  const addBtn = el('button', { class: 'primary' }, 'Add grant'); // submits the form
  // Real <form> so Enter-to-submit works and form semantics apply (matches the
  // 'Send a message'/'New project' panels).
  const addForm = el('form', { class: 'card stack', onsubmit: async (e) => {
    e.preventDefault();
    err.textContent = '';
    const principal = kindSel.value === '*' ? '*' : `${kindSel.value}:${nameInput.value.trim()}`;
    if (principal.endsWith(':')) { invalid(nameInput, kindSel.value === 'user' ? 'Enter the account ID.' : 'Enter the group name.'); return; }
    const action = actionInput.value.trim();
    if (!action) { invalid(actionInput, 'Choose a permission or enter a custom one.'); return; }
    // The server refuses a permission it never checks, and a resource that
    // permission is never checked against, and says why (GRANT_NEVER_MATCHES).
    // KNOWN_ACTIONS only feeds the suggestions; brand.switch, token.manage,
    // collab.join and more are enforced but unlisted.
    addBtn.disabled = true;
    try {
      await api('/api/v1/grants', { method: 'POST', body: {
        principal, action, resource: resourceInput.value.trim() || '*', effect: effectSel.value,
      } });
      toast(`${effectSel.value === 'deny' ? 'Denied' : 'Allowed'} ${action} for ${principal}`);
      route();
    } catch (e) { err.textContent = e.message; addBtn.disabled = false; }
  } },
    headingWithTip('h2', 'Add grant', 'Choose who the rule applies to, the permission and its scope. A matching deny takes precedence over an allow.'),
    datalist,
    el('div', { class: 'grant-fields' },
      field('Applies to', kindSel), nameField,
      field('Permission', actionInput), field('Effect', effectSel),
      el('div', { class: 'grant-scope' },
        field('Resource scope', resourceInput,
          '* matches everything. Some permissions narrow further: tool:<id> for using a tool, exporting from it and linking to it, destination:<id> for delivery, project:<id> or session:<id> for sessions and comments, programme:<id> for one partner programme, chain:<id> for approvals.'))),
    preview,
    el('p', {}, addBtn),
    err);

  const impactHost = el('div', { class: 'stack' });
  if (typeof renderPolicyImpactPanel === 'function') {
    renderPolicyImpactPanel(impactHost, {
      el,
      api,
      toast,
      form: addForm,
      getProposal: () => {
        const principal = kindSel.value === '*' ? '*' : `${kindSel.value}:${nameInput.value.trim()}`;
        const action = actionInput.value.trim();
        if (!action || principal.endsWith(':')) return null;
        return {
          kind: 'grant',
          operation: 'create',
          grant: {
            principal,
            action,
            resource: resourceInput.value.trim() || '*',
            effect: effectSel.value,
          },
        };
      },
      onRefresh: () => { route(); },
      onApplied: (applied) => {
        // Keep the rendered rollback button visible until the operator rolls back or refreshes.
        if (applied?.rolledBack || !applied?.rollback?.restorePayload) route();
      },
    });
  }

  const composer = el('details', { class: 'compose-section grant-compose', open: sorted.length ? null : 'true' },
    el('summary', {}, el('span', { class: 'section-h' }, 'Add a grant')), addForm, impactHost);
  const openComposer = el('button', { type: 'button', class: 'primary page-action', onclick: () => {
    composer.open = true; scrollIntoViewMotionSafe(composer); kindSel.focus({ preventScroll: true });
  } }, navIcon('grants'), 'Add grant');

  // grant.create / grant.delete are template-literal actions in grantMutation —
  // easy to miss when grepping the audit vocabulary, but they are audited.
  const hdr = await activityHeader('Grant edits and wider governance changes per day.', [
    { key: 'a', label: 'Grant edits', match: ['grant.'] },
    { key: 'b', label: 'Other governance', match: ['policy.', 'chain.edit', 'config.apply'] },
  ]);
  main.append(
    el('div', { class: 'page-heading' },
      headingWithTip('h1', 'Permissions', [
        'Allow or deny a permission for a group, a person or everyone.',
        'A matching deny always wins, then a matching allow, then the member’s role decides. Deny export.download to a group to route them through approvals; allow policy.edit to your brand group to delegate tool governance. Owner-only actions can only be granted by an owner.',
      ]),
      openComposer),
    ...(hdr ? [hdr] : []),
    el('div', { class: 'card' },
      el('h2', {}, 'Active grants'),
      sorted.length
        ? dataTable(
            ['Principal', { label: 'Action', w: '180px' }, { label: 'Resource', w: '220px' }, 'Effect', { label: 'Actions', w: '1%', sort: false }],
            sorted,
            {
              sortable: true,
              filter: true,
              renderRow: grantRow,
              sortValues: (g) => [g.principal, g.action, g.resource, g.effect, ''],
              searchText: (g) => {
                const grp = g.principal.replace(/^group:/, '');
                const label = programmeGroupNames.has(grp) ? groupLabel(grp) : '';
                return `${g.principal} ${label} ${g.action} ${g.resource} ${g.effect} ${g.neverMatches ?? ''}`.toLowerCase();
              },
            })
        : el('p', { class: 'empty' }, 'No grants yet. Everyone has the permissions their role gives them. Add a grant to allow or deny one permission for a group or a person.')),
    composer,
  );
}

// ── preview-as-group (plans/03) ─────────────────────────────────────────────
// Verify governance before members hit it: enter a group set and see the exact
// org-config a member with those groups would receive — role, permission bits,
// tool visibility, locked presets / restricted choices / hidden inputs, and the
// profile policy. Server-computed through the same assembler the real poll uses,
// so the preview cannot drift from reality.

function accessDetail(access, note) {
  // The overlay's name and the rule's reason, for the admin only: Preview sends
  // them apart from the member's org-config, which never carries them.
  const by = note?.by
    ? el('span', { class: 'muted' }, ` · set by ${note.by}${note.reason ? `: ${note.reason}` : ''}`)
    : note?.reason ? el('span', { class: 'muted' }, ` · ${note.reason}`) : null;
  if (!access) return el('span', {}, el('span', { class: 'muted' }, 'editable'), by);
  if (access.level === 'locked') return el('span', {}, el('span', { class: 'status expired' }, 'locked'), ' → ', el('span', { class: 'mono' }, showValue(access.value)), by);
  if (access.level === 'choice') return el('span', {}, el('span', { class: 'status expired' }, 'choice'), ' → ', el('span', { class: 'mono' }, (access.allow ?? []).map(showValue).join(', ')), by);
  if (access.level === 'hidden') return el('span', {}, el('span', { class: 'status revoked' }, 'hidden'), by);
  return el('span', {}, el('span', { class: 'muted' }, access.level), by);
}

/** Which partner rule decided an input, for the admin (plans/82). Never shown
 *  to a partner: org-config carries no explanation. */
function ruleWhy(why) {
  if (!why) return null;
  const name = (g) => programmeGroupNames.get(g) ?? companyGroupNames.get(g)?.name ?? g;
  const does = { editable: 'leaves the input editable', choice: 'offers a choice', locked: 'locks the input', hidden: 'hides the input' };
  const company = companyGroupNames.get(why.group);
  const decided = why.scope === 'company'
    ? `Decided by the rule for ${name(why.group)}${company ? `, a company in ${company.programme}` : ''}${why.over ? `, which overrides the rule for ${name(why.over)}` : ''}.`
    : `Decided by the rule for ${name(why.group)}.`;
  const others = why.others?.length
    ? ` ${why.others.map((o) => `${name(o.group)} ${does[o.level] ?? o.level}`).join('; ')}, and the stricter rule wins.`
    : '';
  return el('div', { class: 'muted' }, decided + others);
}

function renderPreview(data) {
  const { preview, orgConfig } = data;
  const heading = preview.groups.length ? preview.groups.map(groupLabel).join(', ') : 'a member with no groups';

  const canRows = Object.entries(orgConfig.can).map(([action, ok]) => el('tr', {},
    el('td', { class: 'mono' }, action),
    el('td', {}, el('span', { class: `status ${ok ? 'live' : 'revoked'}` }, ok ? 'allowed' : 'denied'))));

  const govToolIds = Object.keys(orgConfig.tools);
  const toolBlocks = govToolIds.length
    ? govToolIds.map((id) => {
        const t = orgConfig.tools[id];
        const whyFor = preview.why?.[id] ?? {};
        const notesFor = preview.attribution?.[id] ?? {};
        const inputRows = [
          ...(t.inputs ?? []).map((i) => el('tr', {}, el('td', { class: 'mono' }, i.id), el('td', {}, accessDetail(i.access, notesFor[i.id]), ruleWhy(whyFor[i.id])))),
          ...(t.hidden ?? []).filter((h) => !(t.inputs ?? []).some((i) => i.id === h))
            .map((h) => el('tr', {}, el('td', { class: 'mono' }, h), el('td', {}, accessDetail({ level: 'hidden' }, notesFor[h]), ruleWhy(whyFor[h])))),
          // An input a partner rule left editable (a company's exception) has
          // no row on the app's wire, but the admin should see what decided.
          ...Object.keys(whyFor).filter((k) => !(t.inputs ?? []).some((i) => i.id === k) && !(t.hidden ?? []).includes(k))
            .map((k) => el('tr', {}, el('td', { class: 'mono' }, k), el('td', {}, accessDetail(null, notesFor[k]), ruleWhy(whyFor[k])))),
        ];
        // A tool's own export answer, where a grant naming the tool differs from
        // the Permissions table above.
        const exportNotes = Object.entries(t.can ?? {}).map(([action, allowed]) =>
          `${action} ${allowed ? 'allowed' : 'denied'} for this tool`);
        return el('div', { style: 'margin-top:10px' },
          el('div', {}, el('span', { class: 'mono' }, id),
            t.approvalChain ? el('span', { class: 'muted' }, ` · approval: ${t.approvalChain}`) : null,
            exportNotes.length ? el('span', { class: 'muted' }, ` · ${exportNotes.join(', ')}`) : null),
          inputRows.length ? dataTable(['Input', 'Access'], inputRows) : el('p', { class: 'muted' }, 'Visible. No per-input rules resolved for this tool.'));
      })
    : [el('p', { class: 'empty' }, 'No governed tools are visible to this group (ungoverned tools are always visible and fully editable).')];

  const profileRows = Object.entries(orgConfig.profilePolicy).map(([field, p]) => el('tr', {},
    el('td', { class: 'mono' }, field),
    el('td', {}, p.mode),
    el('td', { class: 'mono' }, p.value === undefined ? '—' : showValue(p.value))));

  // What the catalog would serve these groups: for a partner programme, the
  // tools and assets its people get and nothing else.
  const assets = preview.assets;
  const assetCard = assets ? el('div', { class: 'card stack' },
    el('h2', {}, 'Assets'),
    el('p', { class: 'sub' }, preview.scoped
      ? 'A partner programme sees the design system’s tokens, fonts and palettes, and the collections, assets and providers that list its group. Nothing shared with everyone reaches the programme.'
      : 'Everything the catalog serves these groups.'),
    el('p', {}, `${assets.count} asset${assets.count === 1 ? '' : 's'}`,
      Object.keys(assets.byType ?? {}).length ? el('span', { class: 'muted' }, ` · ${Object.entries(assets.byType).map(([type, n]) => `${n} ${type}`).join(', ')}`) : null),
    assets.collections?.length
      ? dataTable(['Collection', 'Assets'], assets.collections.map((c) => el('tr', {}, el('td', {}, c.name), el('td', {}, String(c.members)))))
      : el('p', { class: 'muted' }, 'No collections.'),
    assets.sample?.length
      ? el('p', { class: 'chips' }, ...assets.sample.map((a) => el('span', { class: 'chip', title: a.id }, a.name)))
      : null,
    assets.licence ? previewLicence(assets.licence) : null) : null;
  // The templates these groups get (plans/82 M2). The app is told only which
  // inputs it may offer; the lines under each template are for the admin.
  const templates = preview.templates ?? [];
  // For a company's groups, each template is drawn as they get it (plans/82 M3),
  // through the same render path and company resolver a partner's render takes.
  const company = orgConfig.partner?.company;
  const drawing = (t) => {
    const host = el('div', { class: 'preview-drawing' }, el('span', { class: 'muted' }, 'Drawing…'));
    void fetch('/api/v1/org-config/preview/render', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ groups: preview.groups, template: t.id }) })
      .then(async (res) => {
        if (!res.ok) throw new Error((await res.json().catch(() => null))?.error?.message ?? res.statusText);
        host.replaceChildren(el('img', { src: URL.createObjectURL(await res.blob()), alt: `${t.name} as ${heading} get it` }));
      })
      .catch((e) => host.replaceChildren(el('span', { class: 'muted' }, `Not drawn here: ${e.message}`)));
    return host;
  };
  const templatesCard = templates.length ? el('div', { class: 'card stack' },
    el('h2', {}, 'Templates'),
    el('p', { class: 'sub' }, company
      ? `What each template lets these groups change, drawn as ${company.name} gets it. The notes under each are for you; the app is told only what it may offer.`
      : 'What each template lets these groups change. The notes under each are for you; the app is told only what it may offer.'),
    dataTable(['Template', 'Can change', 'Fixed'], templates.map((t) => el('tr', {},
      el('td', {}, el('strong', {}, t.name), ' ', el('span', { class: 'muted' }, t.toolVersion ?? `version ${t.version}`),
        t.retired ? el('div', { class: 'muted' }, `Retired${t.replacedBy ? `. Replaced by ${t.replacedBy.name}` : ''}.`) : null,
        company && !t.retired ? drawing(t) : null),
      el('td', {}, t.canChange.join(', ') || 'Nothing'),
      el('td', {}, t.fixed.join(', ') || 'Nothing', ...t.why.map((line) => el('div', { class: 'muted' }, line))))), { sortable: false })) : null;
  // The company these groups speak for, with the details their pieces carry.
  const partnerCard = orgConfig.partner ? el('div', { class: 'card stack' },
    el('h2', {}, 'Partner company'),
    company
      ? el('p', {}, el('strong', {}, company.name), el('span', { class: 'muted' }, ` · details revision ${company.revision}${orgConfig.partner.programme ? ` · ${orgConfig.partner.programme.name}` : ''}`))
      : el('p', { class: 'muted' }, 'These groups are in no single company, so no company details fill their templates.'),
    company ? dataTable(['Detail', 'Value'], [
      ['Logos', ['light', 'dark', 'mark'].filter((k) => company.logos?.[k]).map((k) => ({ light: 'light surfaces', dark: 'dark surfaces', mark: 'mark' }[k])).join(', ') || 'None yet'],
      // The kit line the company's people read under Design system in their tools.
      ['Partner kit', company.kit ? `${company.kit.label} · revision ${company.kit.revision}` : 'None yet'],
      ['Website', company.website ?? '—'],
      ['Contact', company.contact ? [company.contact.name, company.contact.email, company.contact.phone].filter(Boolean).join(', ') : '—'],
      ['Address', company.address ? company.address.split('\n').join(', ') : '—'], ['Currency', company.currency ?? '—'], ['Tax note', company.taxNote ?? '—'],
    ].map(([k, v]) => el('tr', {}, el('td', {}, k), el('td', {}, v))), { sortable: false }) : null) : null;
  const fe = orgConfig.firstExperience;
  const hiddenSet = new Set(preview.hiddenTools ?? []);
  const describeChoice = (p) => !p || p.mode === 'user'
    ? 'Let people choose'
    : `${p.mode === 'locked' ? 'Locked' : 'Default'}: ${p.value}`;
  const describeFeatured = (p, defaultLabel) => {
    if (!p || p.mode === 'pack' || p.mode === 'default') return defaultLabel;
    if (p.mode === 'none') return 'Hidden';
    const items = p.items ?? [];
    const visible = items.filter((id) => !hiddenSet.has(id));
    const withheld = items.filter((id) => hiddenSet.has(id));
    const main = visible.length ? visible.join(', ') : 'none visible to these groups';
    return withheld.length ? `Custom: ${main} (${withheld.join(', ')} hidden from these groups)` : `Custom: ${main}`;
  };
  const describeWelcome = (w) => {
    if (!w || w.mode === 'default') return 'Default welcome';
    if (w.mode === 'none') return 'Hidden';
    return `Custom: "${w.title}"${w.ctaLabel ? ` (${w.ctaLabel})` : ''}`;
  };
  const firstUseCard = fe ? el('div', { class: 'card stack' },
    el('h2', {}, 'First-use experience'),
    el('p', { class: 'sub' }, 'How Lolly opens before someone builds their own favourites, after filtering featured items through these groups’ tool visibility.'),
    dataTable(['Setting', 'Effective for these groups'], [
      ['Theme', describeChoice(fe.theme)],
      ['Starting view', describeChoice(fe.defaultView)],
      ['Featured tools', describeFeatured(fe.featuredTools, 'Curated pack defaults')],
      ['Featured utilities', describeFeatured(fe.featuredUtilities, 'Default starter utilities')],
      ['Welcome notice', describeWelcome(fe.welcome)],
    ].map(([k, v]) => el('tr', {}, el('td', {}, k), el('td', {}, v))), { sortable: false })) : null;
  return el('div', {},
    el('div', { class: 'card stack' },
      el('h2', {}, `As ${heading}`),
      el('p', {}, 'Effective role: ', el('span', { class: 'status review' }, orgConfig.session.role),
        preview.role !== 'member' ? el('span', { class: 'muted' }, `  (these groups escalate role via sign-in)`) : null),
      preview.scoped ? el('p', {}, el('span', { class: 'status live' }, 'Partner programme'), ' ',
        `uses ${preview.visibleTools?.length ?? 0} tool${preview.visibleTools?.length === 1 ? '' : 's'}: `,
        el('span', { class: 'mono' }, (preview.visibleTools ?? []).join(', ') || 'none yet')) : null,
      preview.templatesOnly?.length ? el('p', {}, el('span', { class: 'status review' }, 'Templates only'), ' ',
        preview.templatesOnly.map((o) => `${o.toolName}, only through its published templates, set by ${o.setBy.join(' and ')}`).join('. ') + '.') : null,
      el('p', { class: 'sub' }, `${orgConfig.inboxUnread} unread inbox message${orgConfig.inboxUnread === 1 ? '' : 's'} would target this group.`)),
    firstUseCard,
    partnerCard,
    templatesCard,
    assetCard,
    el('div', { class: 'card stack' }, el('h2', {}, 'Permissions'), dataTable(['Action', 'Effective'], canRows)),
    el('div', { class: 'card stack' },
      el('h2', {}, 'Tools'),
      el('p', { class: 'sub' }, 'Governed tools this group can see, with each input’s effective access. Other tools are visible and editable unless they are listed as hidden below.'),
      ...toolBlocks,
      preview.hiddenTools?.length
        ? el('p', { style: 'margin-top:12px' }, el('span', { class: 'status revoked' }, 'hidden from this group'), ' ',
            el('span', { class: 'mono' }, preview.hiddenTools.join(', ')))
        : null),
    el('div', { class: 'card stack' },
      el('h2', {}, 'Profile fields'), dataTable(['Field', 'Access', 'Locked to'], profileRows)),
  );
}

// Licences in Preview (plans/82 M4), for the admin: what the gate holds back
// from these groups, in either mode, and what was shared anyway and by whom.
function previewLicence(l) {
  const files = (n) => `${n} ${n === 1 ? 'file' : 'files'}`;
  const day = (iso) => new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' });
  return el('div', { class: 'stack' },
    el('h3', {}, 'Licences'),
    el('p', { class: 'sub flush' }, l.line),
    el('p', {}, l.mode === 'gate'
      ? `${files(l.onceGated)} reach them. Held back (licence): ${l.heldBack}.`
      : `${files(l.onceGated)} once the gate is on (${l.total} today). Held back (licence): ${l.heldBack}.`),
    el('p', { class: 'muted' }, `Shared anyway: ${l.sharedAnyway}. Needs choosing again: ${l.needsChoosing}.`),
    l.shared?.length
      ? el('ul', {}, ...l.shared.map((f) => el('li', {}, `${f.name}, ${f.licence}, chosen by ${f.chosenBy}, ${day(f.chosenAt)}`)))
      : null);
}

export async function viewPreview(main, params) {
  const groupsInput = el('input', { placeholder: 'marketing, brand-team' });
  const resultHost = el('div', {});
  const err = errSpan();

  const run = async (groupsStr) => {
    groupsInput.value = groupsStr;
    err.textContent = '';
    resultHost.replaceChildren();
    try {
      const data = await api(`/api/v1/org-config/preview?groups=${encodeURIComponent(groupsStr)}`);
      resultHost.replaceChildren(renderPreview(data));
    } catch (e) { err.textContent = e.message; }
  };
  const previewBtn = el('button', { class: 'primary', onclick: () => run(groupsInput.value) }, 'Preview');

  // Suggestion chips: the role-escalating groups always, plus any group named
  // in a tool overlay (same policy.edit gate as this view, so always available).
  let suggestions = ['owner', 'admin', 'approver', 'author'];
  // Programme names for the chips and the heading; a programme with no rules
  // yet is offered too, so an admin can preview it before writing any.
  const programmes = await api('/api/v1/programmes').then((r) => r.programmes ?? []).catch(() => []);
  // Programme and company names for the headings and the "which rule decided" lines.
  await api('/api/v1/groups').then((r) => noteGroups(r.groups ?? [])).catch(() => undefined);
  try {
    const { tools } = await api('/api/v1/policy/tools');
    const seen = new Set();
    for (const t of tools) {
      for (const g of t.overlay?.visibility?.groups ?? []) if (g !== '*') seen.add(g);
      for (const rules of Object.values(t.overlay?.inputAccess ?? {})) {
        for (const r of rules) for (const g of r.groups) if (g !== '*') seen.add(g);
      }
    }
    suggestions = [...new Set([...suggestions, ...[...seen].filter((g) => !g.startsWith('programme-')).sort(), ...programmes.map((p) => p.group)])];
  } catch (e) {
    // A member who lands on this admin-only view degrades the way every other
    // view does: let the 403 reach the router, which renders the role message.
    // Anything else stays best-effort, since the free-text field always works.
    // Someone who manages programmes may preview a programme's groups without
    // policy.edit; they get the page without the rule-group suggestions.
    if (e.status === 403 && !params?.get?.('groups')) throw e;
  }

  main.append(
    el('h1', {}, 'Access preview'),
    el('p', { class: 'sub' }, 'Check the role, permissions and tools available to selected groups. This preview does not change anyone’s access.'),
    el('div', { class: 'card' },
      el('div', { class: 'formrow' }, field('Groups (comma-separated)', groupsInput)),
      el('p', {}, previewBtn),
      suggestions.length
        ? el('p', { class: 'chips' }, el('span', { class: 'muted' }, 'Quick pick: '),
            ...suggestions.map((g) => el('button', { class: 'chip', title: g, onclick: () => run(g) }, groupLabel(g))))
        : null,
      err),
    resultHost,
  );
  // #/preview?groups=programme-resellers, the link each partner programme offers.
  const wanted = params?.get?.('groups');
  if (wanted) await run(wanted);
}
