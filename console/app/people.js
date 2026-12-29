/** The people directory, sign-in links and invitations. */
import { announce, api, el, groupLabel, scrollIntoViewMotionSafe, toast, when } from './page.js';
import { authConfig, instanceName, navIcon } from '../app.js';
import { copyButton, copyToClipboard } from './users.js';
import { armConfirmButton, dataTable, errSpan, field, headingWithTip, helpTip, whenCell } from './table.js';
import { relTime } from './approvals.js';
import { inviteLinksCard } from './invite-links.js';

// ── people directory (plans/02) ─────────────────────────────────────────────
// Scales to thousands: every search/filter/sort/page hits the paginated
// /api/v1/users endpoint and re-renders ONLY the results container, so the
// filter controls (which live outside it) keep focus across fetches. A row
// opens an inline detail panel: identity, group membership, per-user tool
// grants, and instant lockout.
export const ROLE_CHOICES = ['owner', 'admin', 'brand-manager', 'approver', 'author', 'member', 'viewer'];

// A search box over a fixed option set (native <datalist> — air-gapped, no
// library). options: [{ value, label }]. Calls onchange(value) with the resolved
// option value ('' = cleared). strict:true only fires on an exact/unique label
// match (for id-valued filters like a person); non-strict passes free text
// through (for name-valued filters like a group). Returns { node, input, set,
// add }: add(option) offers one more option, as an exact match from then on.
let dlSeq = 0;
export function searchSelect(initial, { placeholder = 'Search…', value = '', strict = false, onchange }) {
  const id = `dl-${++dlSeq}`;
  const options = [...initial];
  const byLabel = new Map(options.map((o) => [o.label.toLowerCase(), o]));
  const cur = options.find((o) => o.value === value);
  const input = el('input', { list: id, placeholder, autocomplete: 'off', value: cur ? cur.label : '' });
  const datalist = el('datalist', { id }, ...options.map((o) => el('option', { value: o.label })));
  input.onchange = () => {
    const t = input.value.trim();
    if (!t) return onchange('');
    const exact = byLabel.get(t.toLowerCase());
    if (exact) return onchange(exact.value);
    const partial = options.filter((o) => o.label.toLowerCase().includes(t.toLowerCase()));
    if (partial.length === 1) { input.value = partial[0].label; return onchange(partial[0].value); }
    if (strict) return;              // unresolved id → keep the previous selection
    onchange(t);                     // free text (value === label, e.g. a group name)
  };
  const add = (o) => {
    if (byLabel.has(o.label.toLowerCase())) return;
    options.push(o);
    byLabel.set(o.label.toLowerCase(), o);
    datalist.append(el('option', { value: o.label }));
  };
  return { node: el('span', { class: 'search-select' }, input, datalist), input, set: (v) => { input.value = v; }, add };
}

// ── password sign-in links (plans/74) ─────────────────────────────────────────
// With email and password sign-in on, a person sets their password from a
// one-time link an admin issues here. Nothing is emailed: the button asks the
// server for a link, copies it, and shows it to pass on by chat or email.
const passwordSignInOn = () => (authConfig?.providers ?? []).some((p) => p.kind === 'password');

/** Issue a link for `email`, copy it, and show it in `host`. Throws on a
 *  refusal (the caller shows the message). */
export async function issuePasswordLink(email, purpose, host) {
  const r = await api('/api/v1/admin/password-links', { method: 'POST', body: { email, purpose } });
  const copied = await copyToClipboard(r.url);
  const input = el('input', { type: 'text', readonly: 'true', class: 'mono', value: r.url, 'aria-label': `Sign-in link for ${email}`, onfocus: (e) => e.target.select() });
  host.replaceChildren(el('div', { class: 'card mint-out stack' },
    el('div', { class: 'list-bar' },
      el('span', {}, `${purpose === 'reset' ? 'Password link' : 'Sign-in link'} for ${email}`),
      copyButton(() => r.url)),
    input,
    el('p', { class: 'sub flush' }, `Works once, until ${when(r.expiresAt)}.`, copied ? ' Copied to the clipboard.' : ' Copy it from the field above.')));
  // The field may sit below the fold (a long invitation list, a phone):
  // bring it into view and focus it, which also selects the link.
  scrollIntoViewMotionSafe(host);
  input.focus({ preventScroll: true });
  announce(copied ? 'Sign-in link copied to clipboard' : 'Sign-in link ready to copy');
}

// ── invitations (plans/74 W-ID-2, invite spec 4.1 and 4.2) ───────────────────
// "Invite people" on the People view: email addresses plus the local groups
// each person joins at their first sign-in. Nothing is emailed from here:
// every invitation has its own link, and the card builds the invite message
// for the admin to send. One active invitation per address: inviting
// someone again keeps the invitation already there.
const INVITE_EXPIRY_CHOICES = [
  { value: '7', label: '7 days' },
  { value: '30', label: '30 days' },
  { value: '90', label: '90 days' },
  { value: '', label: 'No expiry' },
];
const INVITE_STATUS_CLASS = { pending: 'review', accepted: 'live', expired: 'expired', revoked: 'revoked' };
// The list order: what still needs doing first.
const INVITE_STATUS_RANK = { pending: 0, expired: 1, accepted: 2, revoked: 3 };
const PROJECT_ROLE_LABEL = { viewer: 'Viewer', editor: 'Editor', manager: 'Manager' };
export const projectRoleLabel = (role) => PROJECT_ROLE_LABEL[role] ?? role;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
// "2 Nov" and "Fri 10 Oct 2026" in the viewer's time zone, spelled the same
// on every browser: the invite message is English, like the server pages.
const dayMonth = (iso) => { const d = new Date(iso); return `${d.getDate()} ${MONTHS[d.getMonth()]}`; };
const fullDay = (iso) => { const d = new Date(iso); return `${WEEKDAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`; };
// "Google", "Google or GitHub", "Google, GitHub or Okta".
const orList = (names) => (names.length < 2 ? names[0] ?? '' : `${names.slice(0, -1).join(', ')} or ${names.at(-1)}`);
const emailDomain = (email) => email.slice(email.lastIndexOf('@') + 1).toLowerCase();
// Buttons and links in one row, a space between each.
export const spaced = (nodes) => nodes.filter(Boolean).flatMap((n, i) => (i ? [' ', n] : [n]));
// The workspace name first, everywhere (plans/75 C6).
export const workspaceName = () => authConfig?.instanceName || instanceName;

// The caller's org-config (its invite limits), read at most once a minute.
// Null when it does not load; every reader has a fallback.
let orgConfigMemo = null;
export function orgConfigSoon() {
  if (!orgConfigMemo || Date.now() - orgConfigMemo.at > 60_000) {
    orgConfigMemo = { at: Date.now(), p: api('/api/v1/org-config').catch(() => null) };
  }
  return orgConfigMemo.p;
}

/** What the invite messages and sentences need: GET /api/v1/invitations
 *  context (R16) and the org-config, each part with a fallback. The provider
 *  names leave out the password sign-in, which the message mentions on its
 *  own line when the invitation can set a password. */
export function inviteContext(data, orgConfig) {
  const passwordNames = new Set((authConfig?.providers ?? []).filter((p) => p.kind === 'password').map((p) => p.name));
  const names = Array.isArray(data?.providers) ? data.providers : (authConfig?.providers ?? []).map((p) => p.name);
  return {
    workspace: workspaceName(),
    providers: names.filter((n) => typeof n === 'string' && n && !passwordNames.has(n)),
    inviteNote: typeof data?.inviteNote === 'string' ? data.inviteNote.trim() : '',
    passwordDomains: (data?.passwordDomains ?? orgConfig?.invites?.passwordDomains ?? []).map((d) => String(d).toLowerCase()),
    domains: orgConfig?.invites?.domains ?? [],
    projectRoles: orgConfig?.invites?.projectRoles?.length ? orgConfig.invites.projectRoles : ['viewer', 'editor', 'manager'],
    signInUrl: data?.signInUrl ?? '',
  };
}

/** The invite message an admin copies and sends (invite spec 4.1), from an
 *  invitation wire. English, like the server pages (plans/75 C20). */
export function inviteMessage(inv, ctx) {
  const projects = inv.projects ?? [];
  const one = projects.length === 1 ? projects[0] : null;
  const inviter = one?.invitedBy?.name || inv.inviter?.name;
  const opener = inviter ? `${inviter} invited you to` : 'You are invited to';
  const projectName = (p) => p.name || 'a project';
  const lines = [one
    ? `${opener} ${projectName(one)} on ${ctx.workspace}. Your role: ${projectRoleLabel(one.role)}.`
    : `${opener} ${ctx.workspace}.`];
  if (projects.length > 1) lines.push(`Projects: ${projects.map((p) => `${projectName(p)} (${projectRoleLabel(p.role)})`).join(', ')}.`);
  lines.push(inv.link || ctx.signInUrl);
  lines.push(ctx.providers.length ? `Sign in as ${inv.email} with ${orList(ctx.providers)}.` : `Sign in as ${inv.email}.`);
  if (inv.passwordSetup && inv.password !== 'set') lines.push('Open the link to set your password.');
  if (inv.expiresAt) lines.push(`This invitation ends on ${fullDay(inv.expiresAt)}.`);
  if (ctx.inviteNote) lines.push(ctx.inviteNote);
  return lines.join('\n');
}

/** A pending invitation whose link this person is not shown, because it gives
 *  owner access (`link: null` on the wire). Nothing to copy, so say why. */
const linkIsOwnersOnly = (inv) => inv.status === 'pending' && inv.link === null;
const OWNERS_ONLY_LINK = 'This invitation gives owner access, so only an owner can copy its link.';

/** Who can use an invitation's link. A link that can set a password is a
 *  credential until the password is set. */
function inviteBearerLine(inv) {
  return inv.passwordSetup && inv.password !== 'set'
    ? `Anyone with this link can set the password for ${inv.email} until it is used. Send the link privately.`
    : `The link works only for someone who signs in as ${inv.email}.`;
}

/** Why an address was not invited, one sentence per reason. */
function inviteRefusal(reason, ctx) {
  switch (reason) {
    case 'invites-not-allowed': return 'Not invited. Your role cannot invite new people.';
    case 'domain-not-allowed': return ctx.domains.length
      ? `Not invited. ${ctx.workspace} only invites addresses at ${orList(ctx.domains)}.`
      : `Not invited. ${ctx.workspace} does not invite addresses at that domain.`;
    case 'self': return 'Not invited. That is your own account.';
    case 'account-disabled': return 'Not invited. That account is turned off. Turn the account on first.';
    case 'owner-only': return 'Not invited. Only an owner can change an owner’s groups.';
    default: return 'Not invited.';
  }
}

/** "Copy message": the text to the clipboard. When the clipboard refuses,
 *  the text goes into a read-only box in `host`, already selected. */
export function copyMessageButton(getText, host, copiedNote = 'Invite message copied', label = 'Copy message') {
  const btn = el('button', { type: 'button', onclick: async () => {
    const text = getText();
    if (await copyToClipboard(text)) {
      announce(copiedNote);
      btn.textContent = 'Copied';
      setTimeout(() => { btn.textContent = label; }, 1600);
      return;
    }
    const box = el('textarea', { readonly: 'true', rows: String(text.split('\n').length + 1), 'aria-label': 'Message to copy', onfocus: (e) => e.target.select() });
    box.value = text;
    host.replaceChildren(el('div', { class: 'stack' },
      el('p', { class: 'sub flush' }, 'The clipboard is not available here. Copy the message from this box.'),
      box));
    scrollIntoViewMotionSafe(host);
    box.focus({ preventScroll: true });
    box.select();
    announce('Message ready to copy');
  } }, label);
  return btn;
}

/** One row per address after Invite, Invite again or an approved request
 *  (invite spec 4.1). `r` is an invitation wire with `created`, or an
 *  `already`, `applied` or `refused` result. */
function inviteResultRow(r, ctx) {
  const line = (text, ...actions) => el('div', { class: 'list-bar' },
    el('span', {}, text),
    actions.length ? el('span', {}, ...spaced(actions)) : null);
  if (r.status === 'refused') return line(`${r.email} · ${inviteRefusal(r.reason, ctx)}`);
  if (r.status === 'already') return line(`${r.email} · Already on ${ctx.workspace}`);
  if (r.status === 'applied') return line(`${r.email} · Already on ${ctx.workspace} · joined the groups now`);
  const ends = r.expiresAt ? ` · ends ${dayMonth(r.expiresAt)}` : '';
  if (linkIsOwnersOnly(r)) {
    return el('div', { class: 'stack' },
      line(`${r.email} · ${r.created ? 'Invited' : 'Already invited'}${ends}`),
      el('p', { class: 'sub flush' }, OWNERS_ONLY_LINK));
  }
  const out = el('div');
  const message = copyMessageButton(() => inviteMessage(r, ctx), out);
  return el('div', { class: 'stack' },
    r.created
      ? line(`${r.email} · Invitation ready${ends}`, message, copyButton(() => r.link || ctx.signInUrl))
      : line(`${r.email} · Already invited${ends}`, message),
    el('p', { class: 'sub flush' }, inviteBearerLine(r)),
    out);
}

/** Split pasted text into addresses: commas, semicolons, spaces and new lines
 *  all separate, and surrounding angle brackets or quotes are dropped. The
 *  server checks what is left. */
function parseInviteEmails(text) {
  return [...new Set(String(text).split(/[\s,;]+/)
    .map((s) => s.replace(/^[<"']+|[>"']+$/g, '').trim().toLowerCase())
    .filter(Boolean))];
}

/**
 * Up to two letters for an avatar.
 *
 * A name gives the first letter of each of its first two words. A qualifier in
 * brackets is not part of the name, so "Ada (Admin) Ops" is AO and never "A(".
 * Each word is read from its first letter or digit, so a quote or a dash in
 * front of a word never shows. An account with no name uses the part of its
 * email before the @, and the domain never supplies a letter.
 */
export function initialsOf(name, email) {
  const words = (text) => String(text ?? '')
    .replace(/\([^)]*\)|\[[^\]]*\]|\{[^}]*\}/g, ' ')
    .split(/[\s.@_+-]+/)
    .map((word) => word.replace(/^[^\p{L}\p{N}]+/u, ''))
    .filter(Boolean);
  const first = (word) => Array.from(word)[0] ?? '';
  const named = words(name);
  if (named.length >= 2) return (first(named[0]) + first(named[1])).toUpperCase();
  if (named.length === 1) return first(named[0]).toUpperCase();
  const local = words(String(email ?? '').split('@')[0]);
  if (local.length >= 2) return (first(local[0]) + first(local[1])).toUpperCase();
  if (local.length === 1) return Array.from(local[0]).slice(0, 2).join('').toUpperCase();
  return '?';
}

/** groupOptions: the groups this viewer may invite into, as names or
 *  {name, source} rows, or null when the viewer may not attach groups at all
 *  (attaching groups needs grant.edit, like editing a person's groups). An
 *  owner is also offered IdP groups: on a provider that sends no groups the
 *  owner group exists only as the first owner's IdP group, and inviting into
 *  it is how a second owner joins. */
export async function invitationsSection(groupOptions) {
  let data;
  let orgConfig;
  let linksCard;
  try { [data, orgConfig, linksCard] = await Promise.all([api('/api/v1/invitations'), orgConfigSoon(), inviteLinksCard()]); }
  catch (e) { return el('div', { class: 'card' }, el('h2', {}, 'Invite people'), el('p', { class: 'form-err', role: 'status' }, e.message)); }
  const ctx = inviteContext(data, orgConfig);
  const listHost = el('div', { class: 'stack' });

  // ── the form ──
  const emailsInput = el('textarea', { rows: '3', autocomplete: 'off', spellcheck: 'false', placeholder: 'ana@example.com, bo@example.com' });
  const canGroup = Array.isArray(groupOptions);
  const groupBoxes = (groupOptions ?? []).map((g) => {
    const name = typeof g === 'string' ? g : g.name;
    const fromIdp = typeof g === 'object' && g.source === 'idp';
    const cb = el('input', { type: 'checkbox', value: name });
    return { name, cb, node: el('label', { class: 'chk' }, cb, el('span', { title: name }, groupLabel(name)),
      ...(fromIdp ? [' ', el('span', { class: 'muted' }, '· from sign-in provider')] : [])) };
  });
  const expirySel = el('select', {}, ...INVITE_EXPIRY_CHOICES.map((c) => el('option', { value: c.value, ...(c.value === '30' ? { selected: 'selected' } : {}) }, c.label)));
  const err = errSpan();
  const result = el('div');
  const sendBtn = el('button', { class: 'primary' }, 'Invite');

  // The password tick (invite spec 4.1, M4): the invite link can then set
  // the password for its address, once. It starts ticked while every address
  // typed is in policy.invites.passwordDomains, until the admin changes it.
  // The server honours it only for an admin or owner, and each result says
  // whether the invitation took it.
  let pwTouched = false;
  const pwBox = passwordSignInOn() && data.passwordSignIn !== false
    ? el('input', { type: 'checkbox', onchange: () => { pwTouched = true; } })
    : null;
  const syncPwBox = () => {
    if (!pwBox || pwTouched) return;
    const emails = parseInviteEmails(emailsInput.value);
    pwBox.checked = emails.length > 0 && emails.every((e) => ctx.passwordDomains.includes(emailDomain(e)));
  };
  emailsInput.addEventListener('input', syncPwBox);
  const pwField = pwBox
    ? el('div', { class: 'heading-with-tip' },
        el('label', { class: 'chk' }, pwBox, el('span', {}, 'Let them set a password from the invite link')),
        helpTip(`Anyone with the link can then set the password for that address, once. Send the link privately. Use this for people who cannot use ${ctx.providers.length ? orList(ctx.providers) : 'your other sign-ins'}.`, 'password setup link'))
    : null;

  const admissionNote = !data.admission?.policy
    ? el('p', { class: 'sub' }, 'This instance has no sign-in rule yet, so anyone your identity provider signs in is admitted. Invitations still add their groups at the first sign-in.')
    : data.admission.invitations === false
      ? el('p', { class: 'form-err', role: 'status' }, 'Invitations are switched off in this instance’s configuration (idp.admission.invitations is false), so an invitation does not let anyone sign in.')
      : null;

  const form = el('form', { class: 'card stack', onsubmit: async (e) => {
    e.preventDefault();
    err.textContent = '';
    result.replaceChildren();
    const emails = parseInviteEmails(emailsInput.value);
    if (!emails.length) { err.textContent = 'Enter at least one email address.'; emailsInput.focus(); return; }
    const days = expirySel.value ? Number(expirySel.value) : 0;
    const body = {
      emails,
      groups: groupBoxes.filter((g) => g.cb.checked).map((g) => g.name),
      ...(days ? { expiresAt: new Date(Date.now() + days * 86_400_000).toISOString() } : {}),
      ...(pwBox ? { passwordSetup: pwBox.checked } : {}),
    };
    sendBtn.disabled = true;
    try {
      const r = await api('/api/v1/invitations', { method: 'POST', body });
      const rows = r.invitations ?? [];
      const made = rows.filter((i) => i.created).length;
      emailsInput.value = '';
      if (pwBox) { pwTouched = false; pwBox.checked = false; }
      result.replaceChildren(el('div', { class: 'card mint-out' }, ...rows.map((row) => inviteResultRow(row, ctx))));
      toast(made ? `Invited ${made} ${made === 1 ? 'person' : 'people'}` : 'Nothing new to invite');
      refreshList();
    } catch (e2) { err.textContent = e2.message; }
    sendBtn.disabled = false;
  } },
    headingWithTip('h2', linksCard ? 'Invite by email' : 'Invite people', [
      'Add the email addresses of the people who may sign in. Each person joins the groups you tick at their first sign-in. Invite again makes a new link and ends the old one.',
      `${ctx.workspace} does not send email. Copy each invite message and send the message yourself.`,
    ]),
    admissionNote,
    field('Email addresses', emailsInput),
    el('div', { role: 'group', 'aria-labelledby': 'invite-groups-h' },
      el('div', { class: 'gr-label', id: 'invite-groups-h' }, 'Groups ', el('span', { class: 'muted' }, '· joined at first sign-in')),
      !canGroup
        ? el('p', { class: 'muted' }, 'Inviting into groups needs permission to edit groups. An invitation without groups still lets the person sign in.')
        : groupBoxes.length
          ? el('div', { class: 'chk-list' }, ...groupBoxes.map((g) => g.node))
          : el('p', { class: 'muted' }, 'No local groups yet. Open a person below and create one under Groups, or invite without groups.')),
    pwField,
    el('div', { class: 'formrow' }, field('Expires after', expirySel)),
    el('p', {}, sendBtn),
    err,
    result);

  // ── the list ──
  // One place under the table for what a row's button produces: a sign-in
  // link, an invitation made again, or a message the clipboard refused.
  const linkOut = el('div');
  const showOut = (node) => {
    linkOut.replaceChildren(el('div', { class: 'card mint-out' }, node));
    scrollIntoViewMotionSafe(linkOut);
  };
  const madeFrom = (inv) => {
    if (inv.createdVia === 'request') return 'Request';
    if (inv.createdVia === 'link') return 'Invite link';
    if (inv.createdVia !== 'project') return 'Console';
    const p = inv.projects?.[0];
    if (!p) return 'A project';
    return p.invitedBy?.name ? `${p.name || 'A project'} (${p.invitedBy.name})` : p.name || 'A project';
  };
  let currentInvitations = [], visibleInvitations = [], query = '', statusFilter = 'all', bulkBusy = false;
  const selected = new Set();
  const rowChecks = new Map();
  const selectionNote = el('span', { role: 'status', class: 'sub' });
  const bulkError = el('p', { class: 'form-err', role: 'status' });
  const selectVisible = el('input', { type: 'checkbox', 'aria-label': 'Select matching invitations', onchange: () => {
    for (const inv of visibleInvitations) { if (selectVisible.checked) selected.add(inv.id); else selected.delete(inv.id); }
    syncSelection();
  } });
  const selectedRows = () => currentInvitations.filter(inv => selected.has(inv.id));
  function syncSelection() {
    for (const [id, check] of rowChecks) { check.checked = selected.has(id); check.disabled = bulkBusy; }
    const visibleSelected = visibleInvitations.filter(inv => selected.has(inv.id)).length;
    selectVisible.checked = visibleInvitations.length > 0 && visibleSelected === visibleInvitations.length;
    selectVisible.indeterminate = visibleSelected > 0 && visibleSelected < visibleInvitations.length;
    selectVisible.disabled = bulkBusy || !visibleInvitations.length;
    const rows = selectedRows(), pending = rows.filter(inv => inv.status === 'pending').length;
    selectionNote.textContent = rows.length ? `${rows.length} selected · ${pending} waiting` : 'Select invitations to manage them together.';
    bulkCopy.disabled = bulkBusy || !pending;
    bulkReplace.disabled = bulkBusy || !pending;
    bulkRevoke.disabled = bulkBusy || !rows.some(inv => inv.status === 'pending' || inv.status === 'accepted');
    bulkAgain.disabled = bulkBusy || !rows.some(inv => inv.status === 'expired' || inv.status === 'revoked');
  }
  async function bulkRun(action, eligible, disarm = () => {}) {
    const rows = selectedRows().filter(eligible);
    if (!rows.length || bulkBusy) { disarm(); return; }
    bulkBusy = true; bulkError.textContent = ''; syncSelection();
    let completed = 0; const failures = [], results = [];
    for (const inv of rows) {
      const id = encodeURIComponent(inv.id);
      try {
        const answer = await api(`/api/v1/invitations/${id}${action === 'replace' ? '/link' : action === 'again' ? '/reinvite' : ''}`, { method: action === 'revoke' ? 'DELETE' : 'POST', ...(action === 'revoke' ? {} : { body: {} }) });
        completed++; selected.delete(inv.id);
        if (action === 'again' && answer?.invitation) results.push(inviteResultRow({ ...answer.invitation, created: true }, ctx));
      } catch (error) { failures.push(`${inv.email}: ${error.message}`); }
    }
    bulkBusy = false; disarm();
    if (results.length) showOut(el('div', { class: 'stack' }, ...results));
    await refreshList(); syncSelection();
    if (failures.length) bulkError.textContent = `${completed} completed. ${failures.join(' ')}`;
    toast(`${completed} invitation${completed === 1 ? '' : 's'} ${action === 'revoke' ? 'revoked' : action === 'replace' ? 'updated with new links' : 'created again'}.`);
  }
  const bulkCopy = copyMessageButton(() => selectedRows().filter(inv => inv.status === 'pending').map(inv => inviteMessage(inv, ctx)).join('\n\n'), linkOut, 'Selected invite messages copied', 'Copy selected messages');
  bulkCopy.title = 'Copy a separate invitation message for each selected waiting invitation';
  const bulkReplace = armConfirmButton({}, 'Replace links', 'Replace selected links?', disarm => bulkRun('replace', inv => inv.status === 'pending', disarm));
  bulkReplace.title = 'Replace links for selected waiting invitations. Earlier links stop working.';
  const bulkRevoke = armConfirmButton({ class: 'danger' }, 'Revoke invitations', 'Revoke selected invitations?', disarm => bulkRun('revoke', inv => inv.status === 'pending' || inv.status === 'accepted', disarm));
  bulkRevoke.title = 'Stop waiting invitations being accepted. Accepted invitations stop granting future sign-in; existing sessions stay open.';
  const bulkAgain = el('button', { type: 'button', title: 'Create fresh invitations for selected expired or revoked invitations', onclick: () => bulkRun('again', inv => inv.status === 'expired' || inv.status === 'revoked') }, 'Invite selected again');
  const bulk = el('div', { class: 'invite-bulk' }, selectionNote, el('div', { class: 'invite-bulk-actions' }, bulkCopy, bulkReplace, bulkAgain, bulkRevoke), bulkError);
  const search = el('input', { type: 'search', placeholder: 'Search invitations', 'aria-label': 'Search invitations', oninput: () => { query = search.value.toLowerCase().trim(); renderList(currentInvitations); } });
  const status = el('select', { 'aria-label': 'Invitation status', onchange: () => { statusFilter = status.value; renderList(currentInvitations); } }, ...['all', 'pending', 'accepted', 'expired', 'revoked'].map(value => el('option', { value }, value === 'all' ? 'All statuses' : value === 'pending' ? 'Waiting' : value[0].toUpperCase() + value.slice(1))));
  const filters = el('div', { class: 'invite-filters' }, search, status);
  const listBody = el('div', { class: 'stack' });
  listHost.append(el('div', { class: 'card stack invitations-card' },
    headingWithTip('h2', 'Invitations', [
      ...(passwordSignInOn()
        ? ['Copy sign-in link gives the person a link to set a password, for when they cannot use your other sign-ins. It works once, for seven days, and a new link replaces the last one.']
        : []),
      'Revoking a pending invitation stops it being used. Revoking an accepted one blocks that person’s next sign-in unless your sign-in rule lists their email or domain. It does not end a session that is already open: use Disable access on the person for that.',
    ]),
    filters, el('label', { class: 'chk invite-select-all' }, selectVisible, 'Select matching invitations'), bulk, listBody));
  const actionIcon = (node, glyph, tip) => {
    if (!node) return null;
    node.classList.add('invite-action'); node.dataset.actionIcon = glyph;
    node.setAttribute('aria-label', node.textContent); node.title = tip;
    return node;
  };
  function invitationRow(inv) {
    const rowErr = errSpan();
    const id = encodeURIComponent(inv.id);
    const pending = inv.status === 'pending';
    const mayCopy = pending && !linkIsOwnersOnly(inv);
    const statusText = pending ? (inv.openedAt ? `Opened ${relTime(inv.openedAt)}` : 'Waiting')
      : inv.status === 'accepted' ? `Accepted as ${inv.acceptedUser?.email ?? inv.email}`
        : inv.status === 'expired' ? 'Expired' : 'Revoked';
    const passwordText = inv.password === 'set' ? 'Password set' : pending && inv.passwordSetup ? 'Can set a password' : null;

    const newLink = mayCopy
      ? armConfirmButton({}, 'New link', 'Old links stop working?', async (disarm) => {
          rowErr.textContent = '';
          newLink.disabled = true;
          try {
            await api(`/api/v1/invitations/${id}/link`, { method: 'POST', body: {} });
            toast(`New link for ${inv.email}. Earlier links no longer work.`);
            refreshList();
          } catch (e) { rowErr.textContent = e.message; newLink.disabled = false; disarm(); }
        })
      : null;
    const signInLink = mayCopy && passwordSignInOn()
      ? el('button', { type: 'button', onclick: async () => {
          rowErr.textContent = '';
          signInLink.disabled = true;
          try { await issuePasswordLink(inv.email, 'setup', linkOut); } catch (e) { rowErr.textContent = e.message; }
          signInLink.disabled = false;
        } }, 'Copy sign-in link')
      : null;
    // Invite again (R14): a new invitation and link for an expired or revoked
    // row. A 409 carries the address's live invitation, shown instead.
    const again = inv.status === 'expired' || inv.status === 'revoked'
      ? el('button', { type: 'button', onclick: async () => {
          rowErr.textContent = '';
          again.disabled = true;
          try {
            const r = await api(`/api/v1/invitations/${id}/reinvite`, { method: 'POST', body: {} });
            showOut(inviteResultRow({ ...r.invitation, created: true }, ctx));
            toast(`Invited ${inv.email} again`);
            refreshList();
          } catch (e) {
            const live = e.body?.error?.invitation ?? e.body?.invitation;
            if (e.status === 409 && live) showOut(inviteResultRow({ ...live, created: false }, ctx));
            else rowErr.textContent = e.message;
          }
          again.disabled = false;
        } }, 'Invite again')
      : null;
    const revoke = pending || inv.status === 'accepted'
      ? armConfirmButton({ class: 'danger' }, 'Revoke', 'Really revoke?', async (disarm) => {
          rowErr.textContent = '';
          revoke.disabled = true;
          try {
            await api(`/api/v1/invitations/${id}`, { method: 'DELETE' });
            toast(`Invitation for ${inv.email} revoked`);
            refreshList();
          } catch (e) { rowErr.textContent = e.message; revoke.disabled = false; disarm(); }
        })
      : null;
    const actions = [
      mayCopy ? copyMessageButton(() => inviteMessage(inv, ctx), linkOut) : null,
      mayCopy ? copyButton(() => inv.link || ctx.signInUrl) : null,
      newLink,
      signInLink,
      again,
      inv.status === 'accepted' && inv.acceptedUserId
        ? el('a', { href: `#/users?focus=${encodeURIComponent(inv.acceptedUserId)}` }, 'Open person')
        : null,
      revoke,
    ];
    const descriptions = [
      ['message', 'Copy this invitation message'], ['copy', 'Copy the invitation link'],
      ['refresh', 'Replace this link. Earlier links stop working.'], ['key', 'Create a one-time password sign-in link'],
      ['send', 'Invite this person again'], ['person', 'Open this person’s account'], ['revoke', 'Revoke this invitation'],
    ];
    actions.forEach((node, index) => actionIcon(node, ...descriptions[index]));
    const check = el('input', { type: 'checkbox', 'aria-label': `Select invitation for ${inv.email}`, checked: selected.has(inv.id) ? 'checked' : null, onchange: () => {
      if (check.checked) selected.add(inv.id); else selected.delete(inv.id); syncSelection();
    } }); rowChecks.set(inv.id, check);
    const avatar = el('span', { class: 'invite-avatar', 'aria-hidden': 'true' }, initialsOf('', inv.email));
    const projects = inv.projects ?? [];
    return el('tr', { 'data-invitation-id': inv.id },
      el('td', {}, check),
      el('td', { title: inv.email }, el('div', { class: 'invite-account' }, avatar, el('span', {}, inv.email)),
        el('div', { class: 'invite-provenance muted' }, `Invited by ${inv.inviter?.name ?? '—'} · ${madeFrom(inv)}`),
        inv.groups?.length ? [' ', el('div', { class: 'muted' }, `Groups: ${inv.groups.map(groupLabel).join(', ')}`)] : null),
      el('td', {}, projects.length
        ? projects.map((p) => `${p.name || 'A removed project'} (${projectRoleLabel(p.role)})`).join(', ')
        : el('span', { class: 'muted' }, 'none')),
      el('td', { 'data-sort': String(INVITE_STATUS_RANK[inv.status] ?? 9) },
        el('span', { class: `status ${INVITE_STATUS_CLASS[inv.status] ?? ''}` }, statusText),
        passwordText ? [' ', el('div', { class: 'muted' }, passwordText)] : null,
        linkIsOwnersOnly(inv) ? [' ', el('div', { class: 'muted' }, OWNERS_ONLY_LINK)] : null),
      whenCell(inv.status === 'accepted' ? inv.acceptedAt : inv.expiresAt),
      el('td', {}, el('div', { class: 'invite-row-actions' }, ...actions.filter(Boolean)), rowErr));
  }
  function renderList(invitations) {
    currentInvitations = invitations; rowChecks.clear();
    for (const id of selected) if (!invitations.some(inv => inv.id === id)) selected.delete(id);
    // Pending first, then expired (Invite again), then accepted, each newest
    // first; revoked rows fold away under their own heading.
    const ordered = invitations.slice().sort((a, b) =>
      (INVITE_STATUS_RANK[a.status] ?? 9) - (INVITE_STATUS_RANK[b.status] ?? 9) || String(b.createdAt).localeCompare(String(a.createdAt)));
    const filtered = ordered.filter(inv => (statusFilter === 'all' || inv.status === statusFilter) && (!query || [inv.email, inv.status, inv.inviter?.name, ...(inv.projects ?? []).map(p => p.name)].filter(Boolean).join(' ').toLowerCase().includes(query)));
    visibleInvitations = filtered;
    const live = filtered.filter(i => i.status !== 'revoked');
    const revoked = filtered.filter(i => i.status === 'revoked');
    const table = (rows) => dataTable(
      [{ label: 'Select', sort: false, w: '1%' }, 'Account', 'Projects', 'Status', { label: 'Ends or accepted', sort: 'date' }, { label: 'Actions', w: '1%', sort: false }],
      rows.map(invitationRow), { sortable: true, filter: false, csv: true, csvName: 'invitations' });
    const bearer = live.some((i) => i.status === 'pending' && i.passwordSetup && i.password !== 'set');
    const card = el('div', { class: 'stack' },
      live.length
        ? table(live)
        : el('p', { class: 'empty' }, 'No open invitations. Invite someone above.'),
      linkOut,
      revoked.length
        ? el('details', { class: 'ov-section', ...(statusFilter === 'revoked' || query ? { open: 'true' } : {}) },
            el('summary', {}, el('span', { class: 'detail-h section-h' }, `Revoked (${revoked.length})`)),
            table(revoked))
        : null,
      bearer
        ? el('p', { class: 'sub flush' }, 'Anyone with the link of an invitation that can set a password can set that password until it is used. Send those links privately.')
        : null);
    listBody.replaceChildren(card); syncSelection();
  }
  async function refreshList() {
    try { renderList((await api('/api/v1/invitations')).invitations ?? []); }
    catch { /* keep the current list on a transient error */ }
  }
  renderList(data.invitations ?? []); syncSelection();
  return el('div', { class: 'stack invitations-workspace' }, linksCard,
    el('details', { class: 'invite-compose' }, el('summary', {}, navIcon('users'), linksCard ? 'Invite by email' : 'Invite people'), form), listHost);
}
