/** Agent tokens and ending a partnership. */
import { api, el, fmt, toast } from './page.js';
import { armConfirmButton, dataTable, errSpan, field, headingWithTip, numCell } from './table.js';
import { copyButton } from './users.js';
import { route } from '../app.js';

// ── agent tokens and their use (plans/82 M7) ───────────────────────────────
// Every limit shows its value, where it comes from and the use against it, read
// from the routes that enforce them (Andy, 2026-11-07).
const LIMIT_KEYS = [['callsPerMinute', 'calls a minute'], ['rendersPerDay', 'renders a day'], ['rendersPerMonth', 'renders a month']];
const LIMIT_SOURCE = { token: 'set on this token', programme: 'the programme’s', instance: 'the instance default', none: 'no limit for an internal token' };
const countText = (n) => fmt(n ?? 0);
const limitText = (value, unit) => (value === null || value === undefined ? `No cap on ${unit}` : `${countText(value)} ${unit}`);

/** Three limit fields: blank takes the default shown, "No cap" removes the cap. */
function limitFields(overrides = {}, inherited = {}) {
  const rows = LIMIT_KEYS.map(([key, unit]) => {
    const stated = Object.hasOwn(overrides, key);
    const input = el('input', { type: 'number', min: '1', step: '1', inputmode: 'numeric', 'aria-label': `Limit: ${unit}`,
      placeholder: inherited[key] === null || inherited[key] === undefined ? 'No cap' : `${inherited[key]} (default)`,
      ...(stated && overrides[key] !== null ? { value: String(overrides[key]) } : {}) });
    const none = el('input', { type: 'checkbox', ...(stated && overrides[key] === null ? { checked: 'checked' } : {}) });
    const sync = () => { input.disabled = none.checked; };
    none.addEventListener('change', sync); sync();
    return { key, el: el('div', { class: 'limit-field' }, field(sentenceCase(unit), input), el('label', { class: 'chk' }, none, el('span', {}, 'No cap'))), value: () => {
      if (none.checked) return null;
      const raw = input.value.trim();
      if (!raw) return undefined;
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1) throw new Error(`${sentenceCase(unit)}: a whole number from 1, or tick No cap.`);
      return n;
    } };
  });
  return {
    el: el('div', { class: 'grant-fields limit-fields' }, ...rows.map((r) => r.el)),
    value: () => Object.fromEntries(rows.flatMap((r) => { const v = r.value(); return v === undefined ? [] : [[r.key, v]]; })),
  };
}

/** One service token's limits, its use today and an editor (PUT /api/v1/tokens/:id/limits). */
export function tokenLimits(token, defaults) {
  const host = el('div', { class: 'stack token-limits' });
  const editor = el('div');
  const err = errSpan();
  const summary = (t) => {
    const u = t.usage ?? {};
    const refused = (u.week?.rateLimited ?? 0) + (u.week?.budgetRefused ?? 0);
    return el('p', { class: 'sub flush' }, `Limits: ${LIMIT_KEYS.map(([key, unit]) => limitText(t.limits?.[key], unit).toLowerCase()).join(', ')}. `
      + `Today: ${countText(u.today?.calls)} calls, ${countText(u.today?.renders)} renders. This month: ${countText(u.month?.renders)} renders.`
      + (refused ? ` Turned away this week: ${countText(refused)}.` : ''));
  };
  const show = (t, moveFocus = false) => {
    const change = el('button', { type: 'button', 'aria-label': `Change limits for ${t.label}`, onclick: () => {
      // A token in a partner programme falls back to that programme's figures; any other has none.
      const inherited = Object.fromEntries(LIMIT_KEYS.map(([key]) => [key, t.limitSources?.[key] === 'none' ? null
        : t.limitSources?.[key] === 'token' ? (t.programme ? defaults?.[key] : null) : t.limits?.[key]]));
      const fields = limitFields(t.limitOverrides ?? {}, inherited);
      const save = el('button', { type: 'button', class: 'primary', onclick: async () => {
        err.textContent = ''; save.disabled = true;
        try {
          const next = await api(`/api/v1/tokens/${encodeURIComponent(t.id)}/limits`, { method: 'PUT', body: { limits: fields.value() } });
          toast(`Saved the limits for ${t.label}`);
          show({ ...t, ...next }, true);
        } catch (e) { err.textContent = e.message; save.disabled = false; }
      } }, 'Save limits');
      editor.replaceChildren(fields.el, el('p', { class: 'flush' }, save, ' ', el('button', { type: 'button', onclick: () => show(t, true) }, 'Cancel')));
      editor.querySelector('input')?.focus();
    } }, 'Change limits');
    editor.replaceChildren(el('p', { class: 'flush' }, change));
    host.replaceChildren(summary(t), editor, err);
    if (moveFocus) change.focus();
  };
  show(token);
  return host;
}
const sentenceCase = (text) => text.charAt(0).toUpperCase() + text.slice(1);

/** The Tokens card: a programme's agent tokens, or one company's. */
export async function programmeTokens(p, host, { company = null, companies = [] } = {}) {
  let data;
  const query = company ? `?company=${encodeURIComponent(company.id)}` : '';
  try { data = await api(`/api/v1/programmes/${encodeURIComponent(p.id)}/tokens${query}`); }
  catch (e) { host.replaceChildren(el('p', { class: 'form-err' }, e.message)); return; }
  const reload = () => programmeTokens(p, host, { company, companies });
  const base = `/api/v1/programmes/${encodeURIComponent(p.id)}/tokens`;
  const caps = data.caps ?? { scopes: [], defaultScopes: [], ttlDays: { default: 90, min: 1, max: 365 } };
  const companyName = (id) => (company && company.id === id ? company.name : companies.find((c) => c.id === id)?.name ?? id);
  const scopeLabel = (id) => caps.scopes.find((s) => s.id === id)?.label ?? id;
  const day = (iso) => (iso ? new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '');
  const panel = el('div', { class: 'stack token-panel' });
  const err = errSpan();
  const defaults = p.tokenLimitDefaults;

  const row = (t) => {
    const u = t.usage ?? {};
    const lim = t.limits ?? {};
    const src = t.limitSources ?? {};
    const status = t.revokedAt ? el('span', { class: 'status revoked' }, `Revoked ${day(t.revokedAt)}`)
      : t.expired ? el('span', { class: 'status revoked' }, 'Expired')
        : t.expiring ? el('span', { class: 'status expired' }, 'Expiring soon') : el('span', { class: 'status live' }, 'Live');
    const turned = (u.week?.rateLimited ?? 0) + (u.week?.budgetRefused ?? 0);
    const changeLimits = !t.revokedAt && !t.expired ? el('button', { onclick: () => {
      const inherited = {};
      for (const [key] of LIMIT_KEYS) inherited[key] = src[key] === 'token' ? defaults?.limits?.[key] : lim[key];
      const fields = limitFields(t.limitOverrides ?? {}, inherited);
      const pErr = errSpan();
      panel.replaceChildren(el('div', { class: 'card stack token-limits-editor' },
        el('h3', { class: 'flush' }, `Limits for ${t.label}`),
        el('p', { class: 'sub flush' }, 'Leave a field blank to take the programme’s figure. A limit set here applies to this token only.'),
        fields.el,
        el('p', { class: 'programme-actions' },
          el('button', { class: 'primary', onclick: async () => {
            pErr.textContent = '';
            try { await api(`${base}/${encodeURIComponent(t.id)}`, { method: 'PUT', body: { limits: fields.value() } }); toast(`Saved the limits for ${t.label}`); reload(); }
            catch (ex) { pErr.textContent = ex.message; }
          } }, 'Save'),
          el('button', { onclick: () => panel.replaceChildren() }, 'Cancel')),
        pErr));
    } }, 'Change limits') : null;
    const revoke = !t.revokedAt ? armConfirmButton({ class: 'danger' }, 'Revoke', 'Really revoke?', async (disarm) => {
      err.textContent = '';
      try { await api(`${base}/${encodeURIComponent(t.id)}`, { method: 'DELETE' }); toast(`Revoked ${t.label}`); reload(); }
      catch (ex) { err.textContent = ex.message; disarm(); }
    }) : null;
    // One block per cell, so a narrow screen stacks its lines instead of setting them side by side.
    const cell = (...lines) => el('td', {}, el('div', { class: 'cell-lines' }, ...lines.filter(Boolean)));
    return el('tr', {},
      cell(el('strong', {}, t.label), el('div', { class: 'muted' }, [t.company ? companyName(t.company) : `Anyone in ${p.name}`, ...(t.scopes ?? []).map(scopeLabel)].join(' · ')), el('div', {}, status)),
      cell(...LIMIT_KEYS.map(([key, unit]) => el('div', {}, limitText(lim[key], unit), el('span', { class: 'muted' }, ` · ${LIMIT_SOURCE[src[key]] ?? src[key] ?? ''}`)))),
      cell(
        el('div', {}, `${countText(u.today?.calls)} calls, busiest minute ${countText(u.today?.busiestMinute)}`),
        el('div', {}, lim.rendersPerDay ? `${countText(u.today?.renders)} of ${countText(lim.rendersPerDay)} renders` : `${countText(u.today?.renders)} renders`),
        el('div', { class: 'muted' }, `${countText(u.month?.renders)} renders this month`)),
      cell(el('div', {}, turned ? `${countText(turned)} this week` : 'None this week'),
        turned ? el('div', { class: 'muted' }, `${countText(u.week?.rateLimited)} over the call limit, ${countText(u.week?.budgetRefused)} over a render budget`) : null,
        u.lastRefusal ? el('div', { class: 'muted' }, `Last ${day(u.lastRefusal.at)}, ${u.lastRefusal.code}`) : null),
      cell(el('div', {}, t.expiresAt ? day(t.expiresAt) : 'Never'), el('div', { class: 'muted' }, t.lastUsedAt ? `Used ${day(t.lastUsedAt)}` : 'Not used yet')),
      el('td', {}, el('div', { class: 'programme-actions' }, ...[changeLimits, revoke].filter(Boolean))));
  };

  // Mint: a label, the company, scopes within the caps, the tools, a lifetime and limits.
  const label = el('input', { placeholder: 'Rita’s agent', maxlength: '80', 'aria-label': 'Label' });
  const companySel = company ? null : el('select', { 'aria-label': 'Company' }, el('option', { value: '' }, `Anyone in ${p.name}`),
    ...companies.filter((c) => !c.endedAt).map((c) => el('option', { value: c.id }, c.name)));
  const scopeBoxes = caps.scopes.map((s) => ({ id: s.id, box: el('input', { type: 'checkbox', ...(caps.defaultScopes.includes(s.id) ? { checked: 'checked' } : {}) }), s }));
  const ttl = el('input', { type: 'number', min: String(caps.ttlDays.min), max: String(caps.ttlDays.max), step: '1', value: String(caps.ttlDays.default), 'aria-label': 'Days until it expires' });
  const mintLimits = limitFields({}, defaults?.limits ?? {});
  const mintErr = errSpan();
  const mint = el('button', { class: 'primary', onclick: async () => {
    mintErr.textContent = '';
    if (!label.value.trim()) { mintErr.textContent = 'Name the agent or automation.'; label.focus(); return; }
    let limits;
    try { limits = mintLimits.value(); } catch (ex) { mintErr.textContent = ex.message; return; }
    try {
      const made = await api(base, { method: 'POST', body: {
        label: label.value.trim(), ...(company ? { company: company.id } : companySel.value ? { company: companySel.value } : {}),
        scopes: scopeBoxes.filter((b) => b.box.checked).map((b) => b.id), ttlDays: Number(ttl.value), ...(Object.keys(limits).length ? { limits } : {}),
      } });
      // The one time the secret exists outside the agent: shown once, with Copy.
      const secret = el('code', { class: 'token-secret' }, made.token);
      panel.replaceChildren(el('div', { class: 'card stack token-secret-sheet', role: 'dialog', 'aria-label': 'The new token’s secret' },
        el('h3', { class: 'flush' }, `${made.label}: copy the secret now`),
        el('p', { class: 'flush' }, 'This is the only time it is shown. Give it to the partner to put in their agent’s settings. Lolly Work keeps only a hash of it.'),
        el('p', { class: 'token-secret-line' }, secret, ' ', copyButton(() => made.token, 'Copy')),
        el('p', { class: 'sub flush' }, `It expires on ${day(made.expiresAt)}. Its limits: ${LIMIT_KEYS.map(([key, unit]) => limitText(made.limits?.[key], unit)).join(', ')}.`),
        el('p', {}, el('button', { class: 'primary', onclick: () => { panel.replaceChildren(); reload(); } }, 'I have copied it'))));
      label.value = '';
    } catch (ex) { mintErr.textContent = ex.message; }
  } }, 'Mint token');
  const mintForm = el('div', { class: 'stack token-mint' },
    el('h3', {}, 'Mint a token for an agent'),
    el('div', { class: 'grant-fields' }, field('Label', label), companySel ? field('Company', companySel) : null,
      field(`Days until it expires (${caps.ttlDays.min} to ${caps.ttlDays.max})`, ttl)),
    el('div', { class: 'stack' }, el('span', { class: 'field-label' }, 'What it may do'),
      el('div', { class: 'chk-list' }, ...scopeBoxes.map((b) => el('label', { class: 'chk' }, b.box, el('span', {}, b.s.label), el('span', { class: 'muted' }, ` ${b.s.description}`))))),
    el('div', { class: 'stack' }, el('span', { class: 'field-label' }, 'Limits'), mintLimits.el),
    el('p', {}, mint), mintErr);

  // The programme's own figures, which every token here starts from.
  const defaultsLine = defaults ? el('p', { class: 'flush token-defaults' }, 'Every token here starts with ',
    LIMIT_KEYS.map(([key, unit]) => `${limitText(defaults.limits[key], unit).toLowerCase()} (${defaults.sources[key] === 'programme' ? 'set for this programme' : 'the instance default'})`).join(', '), '.') : null;
  const changeDefaults = defaults && !company ? el('button', { onclick: () => {
    const fields = limitFields(Object.fromEntries(LIMIT_KEYS.filter(([key]) => defaults.sources[key] === 'programme').map(([key]) => [key, defaults.limits[key]])), {});
    const dErr = errSpan();
    panel.replaceChildren(el('div', { class: 'card stack' },
      el('h3', { class: 'flush' }, `Limits for every token in ${p.name}`),
      el('p', { class: 'sub flush' }, 'Leave a field blank to take the instance default. A token with its own figure keeps it.'),
      fields.el,
      el('p', { class: 'programme-actions' },
        el('button', { class: 'primary', onclick: async () => {
          dErr.textContent = '';
          let tokenLimits;
          try { tokenLimits = fields.value(); } catch (ex) { dErr.textContent = ex.message; return; }
          try {
            await api(`/api/v1/programmes/${encodeURIComponent(p.id)}`, { method: 'PUT', body: { name: p.name, ...(p.description ? { description: p.description } : {}), tokenLimits: Object.keys(tokenLimits).length ? tokenLimits : null } });
            toast(`Saved the limits for ${p.name}`); route();
          } catch (ex) { dErr.textContent = ex.message; }
        } }, 'Save'),
        el('button', { onclick: () => panel.replaceChildren() }, 'Cancel')),
      dErr));
  } }, 'Change the programme’s limits') : null;

  const tokens = data.tokens ?? [];
  const mintComposer = el('details', { class: 'compose-section', open: tokens.length ? null : 'true' },
    el('summary', {}, el('span', { class: 'section-h' }, 'New agent key')),
    mintForm);
  host.replaceChildren(el('div', { class: 'card stack tokens-card' },
    headingWithTip('h2', company ? `Agent tokens for ${company.name}` : 'Agent tokens',
      `A token lets a partner’s agent use what ${company ? company.name : p.name} gets, over the API and MCP, within the limits below. Partners see their own limits; where a figure comes from is shown only here.`),
    ...[defaultsLine, changeDefaults ? el('p', { class: 'programme-actions' }, changeDefaults) : null].filter(Boolean),
    tokens.length
      ? dataTable(['Token', 'Limits', 'Today', 'Turned away', 'Expires', ''], tokens.map(row), { filter: tokens.length > 8 })
      : el('p', { class: 'muted' }, 'No tokens yet.'),
    err, panel, mintComposer));
}

/** The Usage card: what this programme's tokens did, per token, company and programme, with a CSV of the same cells. */
export async function programmeUsage(p, host, by = 'week') {
  const to = new Date().toISOString().slice(0, 10);
  const from = new Date(Date.now() - (by === 'week' ? 27 : 6) * 86_400_000).toISOString().slice(0, 10);
  const url = `/api/v1/programmes/${encodeURIComponent(p.id)}/usage?from=${from}&to=${to}&by=${by}`;
  let data;
  try { data = await api(url); } catch (e) { host.replaceChildren(el('p', { class: 'form-err' }, e.message)); return; }
  const turnedAway = (c) => Object.values(c.refusals ?? {}).reduce((n, v) => n + v, 0);
  const cells = (c) => [numCell(c.calls), numCell(c.renders), numCell(c.batches?.count ?? 0, `${countText(c.batches?.count)} (${countText(c.batches?.rows)} rows)`),
    numCell((c.deliveries ?? []).reduce((n, d) => n + d.count, 0)),
    el('td', {}, `${countText(c.approvals?.open)} open, ${countText(c.approvals?.approved)} approved, ${countText(c.approvals?.rejected)} rejected`),
    numCell(turnedAway(c))];
  const rows = [
    ...(data.tokens ?? []).map((t) => el('tr', {}, el('td', {}, t.label, el('div', { class: 'muted' }, t.company ? (data.companies ?? []).find((c) => c.id === t.company)?.name ?? t.company : `Anyone in ${p.name}`)), ...cells(t.totals))),
    ...(data.companies ?? []).map((c) => el('tr', { class: 'usage-total' }, el('td', {}, el('strong', {}, `All of ${c.name}`)), ...cells(c.totals))),
    el('tr', { class: 'usage-total' }, el('td', {}, el('strong', {}, `All of ${p.name}`)), ...cells(data.totals ?? {})),
  ];
  const byTool = new Map();
  for (const t of data.tokens ?? []) for (const r of t.totals.rendersByTool ?? []) {
    const key = `${r.toolId} ${r.format}`;
    const cur = byTool.get(key) ?? { toolId: r.toolId, format: r.format, succeeded: 0, failed: 0, cancelled: 0 };
    cur.succeeded += r.succeeded ?? 0; cur.failed += r.failed ?? 0; cur.cancelled += r.cancelled ?? 0;
    byTool.set(key, cur);
  }
  const refusals = Object.entries(data.totals?.refusals ?? {}).filter(([, n]) => n);
  const toggle = el('button', { onclick: () => programmeUsage(p, host, by === 'week' ? 'day' : 'week') }, by === 'week' ? 'Last 7 days, by day' : 'Last 4 weeks, by week');
  host.replaceChildren(el('div', { class: 'card stack usage-card' },
    headingWithTip('h2', 'What agents did',
      'Counts only: no input values, prompts, titles or file names, and nothing an agent says about itself.'),
    el('p', { class: 'sub flush' }, `${by === 'week' ? 'The last 4 weeks' : 'The last 7 days'}, from ${from} to ${to} (UTC).`),
    el('p', { class: 'programme-actions' }, toggle, el('a', { class: 'btn', href: `${url}&format=csv`, download: '' }, 'Download CSV')),
    (data.tokens ?? []).length ? dataTable(['Token', { label: 'Calls', num: true }, { label: 'Renders', num: true }, 'Batches', { label: 'Deliveries', num: true }, 'Approvals', { label: 'Turned away', num: true }], rows, { filter: false })
      : el('p', { class: 'muted' }, 'No agent tokens in this programme yet.'),
    byTool.size ? el('div', { class: 'stack' }, el('h3', { class: 'flush' }, 'Renders by tool'),
      dataTable(['Tool', 'Format', { label: 'Succeeded', num: true }, { label: 'Failed', num: true }, { label: 'Cancelled', num: true }],
        [...byTool.values()].map((r) => el('tr', {}, el('td', {}, r.toolId), el('td', {}, r.format.toUpperCase()), numCell(r.succeeded), numCell(r.failed), numCell(r.cancelled))), { filter: false })) : null,
    refusals.length ? el('p', { class: 'flush' }, 'Turned away, by reason: ', refusals.map(([code, n]) => `${code} ${countText(n)}`).join(', '), '.') : null));
}

// ── ending a partnership (plans/82 M5) ──────────────────────────────────────
// A whole day in UTC: an end date ends at 23:59:59 UTC, so it reads back as the
// same day wherever the admin is.
const utcDay = (iso) => (iso ? new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' }) : '');
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const PROJECT_CHOICES = (p) => [
  ...(p.team ? [['team-readonly', `Move their projects to ${p.team}, read-only (the team that owns this programme)`]] : []),
  ['me-readonly', 'Move their projects to me, read-only'],
  ['me', 'Move their projects to me, editable'],
  ['keep', 'Leave their projects where they are'],
];
const projectsWord = { 'team-readonly': 'moved to the owning team, read-only', 'me-readonly': 'moved to whoever ended it, read-only', me: 'moved to whoever ended it, editable', keep: 'left where they are' };

/** What ending it does, one table per kind. Kinds with nothing in them are named in one line. */
function exitDryRunTables(dry, p, companies = []) {
  const companyName = (id) => companies.find((c) => c.id === id)?.name ?? id;
  const out = [];
  const empty = [];
  const table = (title, count, cols, rows) => {
    if (!count) { empty.push(title.toLowerCase()); return; }
    out.push(el('div', { class: 'stack exit-kind' }, el('h4', { class: 'flush' }, `${title} (${count})`), dataTable(cols, rows, { filter: false })));
  };
  const person = (a) => el('td', {}, a.name || a.email, a.name && a.name !== a.email ? el('div', { class: 'muted' }, a.email) : null);
  const people = [
    ...dry.accounts.map((a) => el('tr', {}, person(a), el('td', {}, 'Access ends'))),
    ...(dry.stays ?? []).map((a) => el('tr', {}, person(a), el('td', {}, 'Stays', el('div', { class: 'muted' }, `Still in ${a.stays.map((x) => x.name ?? x).join(', ')}`)))),
    ...(dry.cannotEnd ?? []).map((a) => el('tr', {}, person(a), el('td', {}, el('span', { class: 'status revoked' }, 'Cannot be ended'), a.reason ? el('div', { class: 'muted' }, a.reason) : null))),
    ...(dry.skipped ?? []).map((sk) => el('tr', {}, el('td', {}, sk.email), el('td', {}, 'Left alone', el('div', { class: 'muted' }, sk.reason)))),
  ];
  table('People', people.length, ['Person', 'What happens'], people);
  const projects = dry.accounts.flatMap((a) => a.projects.map((x) => el('tr', {}, el('td', {}, x.name), el('td', {}, a.name || a.email))));
  table('Projects', projects.length, ['Project', 'Owner now'], projects);
  if (projects.length) out.push(el('p', { class: 'sub flush' }, `Their projects are ${projectsWord[dry.projects] ?? dry.projects}.`));
  const links = dry.accounts.filter((a) => a.links).map((a) => el('tr', {}, person(a), numCell(a.links)));
  table('Share links', links.length, ['Person', { label: 'Links', num: true }], links);
  table('Agent tokens', (dry.tokens ?? []).length, ['Token'], (dry.tokens ?? []).map((t) => el('tr', {}, el('td', {}, t.label))));
  table('Templates to retire', (dry.templates ?? []).length, ['Template', 'What happens'], (dry.templates ?? []).map((t) => el('tr', {}, el('td', {}, t.name),
    el('td', {}, t.action === 'narrow' ? `Stays published to ${(t.keeps ?? []).join(', ')} only` : 'Retired: new starts stop, saved copies keep working'))));
  table('Folders', (dry.folders ?? []).length, ['Folder', 'For'], (dry.folders ?? []).map((f) => el('tr', {}, el('td', {}, f.path || 'All of it', el('div', { class: 'muted' }, f.provider)),
    el('td', {}, f.company ? `Everyone at ${companyName(f.company)}` : `Everyone in ${p.name}`))));
  table('Domain rules', (dry.domainRules ?? []).length, ['Domain', 'Joins'], (dry.domainRules ?? []).map((r) => el('tr', {}, el('td', {}, r.domain),
    el('td', {}, `${r.programme?.name ?? p.name}${r.company ? `, ${r.company.name}` : ''}`))));
  table('Licence choices to withdraw', (dry.rightsChoices ?? []).length, ['Asset', 'Shared with'], (dry.rightsChoices ?? []).map((c) => el('tr', {}, el('td', {}, c.assetId, c.licence ? el('div', { class: 'muted' }, c.licence) : null), el('td', {}, c.group))));
  table('Open invitations', (dry.pendingInvitations ?? []).length, ['Email'], (dry.pendingInvitations ?? []).map((i) => el('tr', {}, el('td', {}, i.email))));
  if (empty.length) out.push(el('p', { class: 'muted flush' }, `Nothing to end among ${empty.join(', ')}.`));
  return out;
}

/** The End card: whose access ends, when, a notice before the end, their projects. */
export function endPartnershipCard(p, { companies = [], domains = [], company = null, reload }) {
  const projectsSel = el('select', { 'aria-label': 'Their projects' }, ...PROJECT_CHOICES(p).map(([value, label]) => el('option', { value }, label)));
  const noTeam = p.team ? null : el('p', { class: 'sub flush' }, 'This programme has no owning team, so their projects move to you. Set an owning team on the programme to send them to that team instead.');
  const whoSel = company
    ? el('select', { 'aria-label': 'Whose access ends', disabled: 'disabled' }, el('option', { value: `company:${company.id}` }, `Everyone at ${company.name}`))
    : el('select', { 'aria-label': 'Whose access ends' },
      el('option', { value: '' }, `Everyone in ${p.name}`),
      ...companies.filter((c) => !c.endedAt).map((c) => el('option', { value: `company:${c.id}` }, `Everyone at ${c.name}`)),
      ...domains.map((d) => el('option', { value: `domain:${d.domain}` }, `Everyone with an address at ${d.domain}`)));
  const who = () => {
    const [kind, id] = whoSel.value.split(/:(.*)/);
    return kind === 'company' ? { company: id } : kind === 'domain' ? { domain: id } : { programme: p.id };
  };
  // When: now, or at the end of a chosen day in UTC. A date ends a programme or a company, never a domain.
  const nowRadio = el('input', { type: 'radio', name: `exit-when-${p.id}-${company?.id ?? ''}`, value: 'now', checked: 'checked' });
  const dateRadio = el('input', { type: 'radio', name: `exit-when-${p.id}-${company?.id ?? ''}`, value: 'date' });
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  const dateIn = el('input', { type: 'date', min: tomorrow, 'aria-label': 'End date', disabled: 'disabled' });
  const noticeBox = el('input', { type: 'checkbox', checked: 'checked', disabled: 'disabled' });
  const noticeLine = el('span', { class: 'muted' });
  const out = el('div', { class: 'stack' });
  const err = errSpan();
  const dated = () => dateRadio.checked;
  const sync = () => {
    const byDomain = who().domain !== undefined;
    dateRadio.disabled = byDomain;
    if (byDomain && dated()) nowRadio.checked = true;
    dateIn.disabled = !dated();
    noticeBox.disabled = !dated();
    noticeLine.textContent = byDomain ? 'A date ends a programme or a company; access through a domain ends now.' : '';
    out.replaceChildren();
  };
  for (const c of [nowRadio, dateRadio, whoSel, projectsSel, dateIn, noticeBox]) c.addEventListener('change', sync);
  const body = (extra = {}) => ({ ...who(), projects: projectsSel.value,
    ...(dated() && dateIn.value ? { at: dateIn.value, notice: noticeBox.checked } : {}), ...extra });
  const preview = async () => {
    err.textContent = ''; out.replaceChildren();
    if (dated() && !dateIn.value) { err.textContent = 'Choose the day it ends.'; dateIn.focus(); return; }
    try {
      const dry = await api('/api/v1/programmes/exit', { method: 'POST', body: body() });
      if (dry.alreadyEnded) { out.replaceChildren(el('p', {}, `This ended on ${utcDay(dry.alreadyEnded.at)}. Reopen it from the ended notice above.`)); return; }
      const ending = dry.accounts.length || dry.pendingInvitations.length || dry.domainRules?.length || dry.tokens?.length || dry.templates?.length || dry.folders?.length || dry.rightsChoices?.length;
      const label = dry.endsAt ? `Schedule the end for ${utcDay(dry.endsAt)}` : dry.accounts.length ? `End access for ${plural(dry.accounts.length, 'person', 'people')} now` : 'End it now';
      const go = armConfirmButton({ class: 'danger' }, label, dry.endsAt ? 'Really schedule it?' : 'Really end it now?', async (disarm) => {
        try {
          const done = await api('/api/v1/programmes/exit', { method: 'POST', body: body({ apply: true }) });
          toast(done.scheduled ? `Ends on ${utcDay(done.endsAt)}` : `Ended access for ${plural(done.accounts.length, 'person', 'people')}`);
          reload();
        } catch (ex) { err.textContent = ex.message; disarm(); }
      });
      const limits = dry.limits ?? {};
      out.replaceChildren(...[
        el('p', {}, dry.endsAt ? `On ${utcDay(dry.endsAt)}, at the end of the day in UTC, as things then stand:` : 'Now:'),
        ...exitDryRunTables(dry, p, company ? [company] : companies),
        el('p', { class: 'sub flush' }, 'Accounts are disabled and signed out everywhere; their links, agent tokens and open invitations stop working. Everything is recorded in Audit, and a receipt keeps what ended so you can reopen it for '
          + `${limits.reopenDays ?? 30} days.`),
        dry.endsAt ? el('p', { class: 'sub flush' }, noticeBox.checked
          ? `They are told ${(limits.noticeDaysBefore ?? [14, 1]).map((d) => plural(d, 'day')).join(' and ')} before the end, in their inbox${limits.email ? ' and by email' : ''}.`
          : 'Nobody is told before the end.') : null,
        ending ? el('p', {}, go) : el('p', { class: 'muted' }, 'Nothing to end.')].filter(Boolean));
    } catch (ex) { err.textContent = ex.message; }
  };
  const whenField = el('div', { class: 'stack exit-when' },
    el('span', { class: 'field-label' }, 'When'),
    el('label', { class: 'chk' }, nowRadio, el('span', {}, 'Now')),
    el('label', { class: 'chk' }, dateRadio, el('span', {}, 'At the end of a day'), ' ', dateIn),
    el('label', { class: 'chk' }, noticeBox, el('span', {}, 'Tell them before the end')),
    noticeLine);
  return el('div', { class: 'card stack' },
    headingWithTip('h2', company ? `End the partnership with ${company.name}` : 'End this partnership',
      'See who has access and what they own, then end it now or on a date.'),
    field('Whose access ends', whoSel), whenField, field('Their projects', projectsSel), noTeam,
    el('p', {}, el('button', { onclick: preview }, 'See what ending it does')), err, out);
}

/** The receipt of one end, as counts. */
function exitReceipt(e) {
  const c = e.counts;
  if (!c) return null;
  const rows = [
    ['Access ended', c.ended], ['Stayed, through another programme', c.stays], ['Could not be ended', c.notEnded], ['Projects moved', c.projects],
    ['Open invitations revoked', c.invitations], ['Agent tokens revoked', c.tokens], ['Templates retired', c.templates], ['Folders ended', c.folders],
    ['Domain rules withdrawn', c.domainRules], ['Licence choices withdrawn', c.rightsChoices],
  ].filter(([, n]) => n);
  return el('div', { class: 'stack' }, el('h3', { class: 'flush' }, 'Receipt'),
    rows.length ? dataTable(['What', { label: 'Count', num: true }], rows.map(([what, n]) => el('tr', {}, el('td', {}, what), numCell(n))), { filter: false }) : el('p', { class: 'muted flush' }, 'Nothing was ended.'),
    el('p', { class: 'sub flush' }, `Receipt ${e.id}${e.via === 'scheduled' ? ', run on its scheduled day' : ''}.`));
}

/**
 * A scheduled end with Change and Cancel, and an ended programme or company with
 * Reopen while it is offered and the receipt below. `company` limits it to one
 * company's ends; without it, the programme's own.
 */
export async function partnershipState(p, host, { company = null, reload } = {}) {
  let data;
  try { data = await api(`/api/v1/programmes/${encodeURIComponent(p.id)}/exits`); }
  catch (e) { host.replaceChildren(el('p', { class: 'form-err' }, e.message)); return; }
  const mine = (data.exits ?? []).filter((e) => (company ? e.company === company.id : !e.company && e.selection?.programme === p.id));
  const target = company ?? p;
  const blocks = [];
  for (const e of mine.filter((x) => x.state === 'scheduled')) {
    const err = errSpan();
    const dateIn = el('input', { type: 'date', value: (e.endsAt ?? '').slice(0, 10), min: new Date(Date.now() + 86_400_000).toISOString().slice(0, 10), 'aria-label': 'New end date' });
    const noticeBox = el('input', { type: 'checkbox', ...(e.notice !== false ? { checked: 'checked' } : {}) });
    const change = el('div', { class: 'stack', hidden: 'hidden' },
      el('div', { class: 'grant-fields' }, field('New end date', dateIn)),
      el('label', { class: 'chk' }, noticeBox, el('span', {}, 'Tell them before the end')),
      el('p', { class: 'programme-actions' }, el('button', { class: 'primary', onclick: async (ev) => {
        err.textContent = ''; ev.currentTarget.disabled = true;
        try { const r = await api(`/api/v1/programmes/exits/${encodeURIComponent(e.id)}`, { method: 'PUT', body: { at: dateIn.value, notice: noticeBox.checked } }); toast(`Ends on ${utcDay(r.endsAt)}`); reload(); }
        catch (ex) { err.textContent = ex.message; ev.currentTarget.disabled = false; }
      } }, 'Save the new date')));
    const cancel = armConfirmButton({}, 'Cancel the end', 'Really cancel it?', async (disarm) => {
      err.textContent = '';
      try { await api(`/api/v1/programmes/exits/${encodeURIComponent(e.id)}`, { method: 'DELETE' }); toast('The end is called off'); reload(); }
      catch (ex) { err.textContent = ex.message; disarm(); }
    });
    blocks.push(el('div', { class: 'card stack exit-state', 'data-exit-state': 'scheduled' },
      el('h2', { class: 'flush' }, el('span', { class: 'status expired' }, 'Scheduled'), ` ${target.name} ends on ${utcDay(e.endsAt)}`),
      el('p', { class: 'sub flush' }, `Set by ${e.createdBy?.name ?? 'an admin'}. Access ends at the end of that day in UTC. ${e.notice !== false ? 'They are told 14 days and 1 day before.' : 'Nobody is told before.'} Their projects are ${projectsWord[e.projects] ?? e.projects ?? 'moved as chosen'}.`),
      el('p', { class: 'programme-actions' }, el('button', { onclick: () => { change.hidden = !change.hidden; } }, 'Change'), cancel),
      change, err));
  }
  if (target.endedAt) {
    const e = mine.find((x) => x.id === target.endedExit) ?? mine.find((x) => x.state === 'done');
    const err = errSpan();
    const review = el('div', { class: 'stack' });
    const giveBack = el('input', { type: 'checkbox', checked: 'checked' });
    const reopen = e?.reopen?.offered ? el('button', { class: 'primary', onclick: async () => {
      err.textContent = ''; review.replaceChildren();
      try {
        const dry = await api(`/api/v1/programmes/exits/${encodeURIComponent(e.id)}/reopen`, { method: 'POST', body: { projects: giveBack.checked } });
        const back = (dry.accounts ?? []).filter((a) => a.result === 'enabled' || a.result === 'rejoined').length;
        const projectsBack = (dry.projects ?? []).filter((x) => x.result === 'returned').length;
        const templatesBack = (dry.templates ?? []).filter((x) => x.result !== 'kept').length;
        const foldersBack = (dry.folders ?? []).filter((x) => x.result === 'restored').length;
        const comesBack = [templatesBack ? plural(templatesBack, 'template') : null, foldersBack ? plural(foldersBack, 'folder') : null].filter(Boolean);
        const go = armConfirmButton({ class: 'primary' }, `Reopen ${target.name}`, 'Really reopen it?', async (disarm) => {
          try { await api(`/api/v1/programmes/exits/${encodeURIComponent(e.id)}/reopen`, { method: 'POST', body: { projects: giveBack.checked, apply: true } }); toast(`Reopened ${target.name}`); reload(); }
          catch (ex) { err.textContent = ex.message; disarm(); }
        });
        const people = (dry.accounts ?? []).map((a) => el('tr', {}, el('td', {}, a.email), el('td', {},
          a.result === 'enabled' || a.result === 'rejoined' ? 'Signs in again' : a.result === 'gone' ? 'Account erased since' : 'Stays disabled', a.reason ? el('div', { class: 'muted' }, a.reason) : null)));
        const st = dry.stayEnded ?? { tokens: 0, links: 0, rightsChoices: [] };
        review.replaceChildren(...[
          el('p', {}, [
            `${plural(back, 'person', 'people')} ${back === 1 ? 'signs' : 'sign'} in again.`,
            projectsBack ? `${plural(projectsBack, 'project')} ${projectsBack === 1 ? 'goes' : 'go'} back to ${projectsBack === 1 ? 'its owner' : 'their owners'}.` : null,
            comesBack.length ? `${comesBack.join(' and ')} ${templatesBack + foldersBack === 1 ? 'comes' : 'come'} back.` : null,
          ].filter(Boolean).join(' ')),
          people.length ? dataTable(['Person', 'After reopening'], people, { filter: false }) : null,
          el('p', { class: 'sub flush' }, `Staying ended: ${plural(st.tokens, 'agent token')}, ${plural(st.links, 'share link')}, ${plural((st.rightsChoices ?? []).length, 'licence choice')} and every session. Make new ones where they are needed.`),
          el('p', {}, go)].filter(Boolean));
      } catch (ex) { err.textContent = ex.message; }
    } }, 'Reopen') : null;
    blocks.push(el('div', { class: 'card stack exit-state', 'data-exit-state': 'ended' },
      el('h2', { class: 'flush' }, el('span', { class: 'status revoked' }, 'Ended'), ` on ${utcDay(target.endedAt)}${e?.createdBy?.name ? ` by ${e.createdBy.name}` : ''}`),
      el('p', { class: 'sub flush' }, `${target.name}’s record, profile and history stay here. Delete removes them.`),
      e?.reopen?.offered ? el('div', { class: 'stack' },
        el('p', { class: 'flush' }, `Reopen puts back what this end took, until ${utcDay(e.reopen.until)}.`),
        el('label', { class: 'chk' }, giveBack, el('span', {}, 'Give their projects back')),
        el('p', { class: 'programme-actions' }, reopen)) : el('p', { class: 'muted flush' }, `Reopen was offered for ${e?.reopen?.days ?? data.reopenDays ?? 30} days after the end. Add the people again by list.`),
      review, err, e ? exitReceipt(e) : null));
  }
  host.replaceChildren(...blocks);
}
