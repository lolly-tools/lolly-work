/** People, their access and requests to join. */
import { relTime } from './approvals.js';
import { ROLE_CHOICES, copyMessageButton, initialsOf, invitationsSection, inviteContext, inviteMessage, issuePasswordLink, orgConfigSoon, projectRoleLabel, searchSelect, spaced } from './people.js';
import { announce, api, el, fmt, groupLabel, programmeGroupNames, scrollIntoViewMotionSafe, sectionTabs, toast, when } from './page.js';
import { armConfirmButton, dataTable, errSpan, field, headingWithTip, loadingCard } from './table.js';
import { activeAccountInspector, setActiveAccountInspector } from './tools.js';
import { authConfig, canAction, consoleReducedMotion, navIcon, session } from '../app.js';
import { idpName } from './theme-tokens.js';
import { activityHeader } from './charts.js';

// ── access requests (plans/74 invite spec 4.3) ───────────────────────────────
// Requests to join the workspace, to use another account for an invitation,
// and to open or edit a project, listed for the people who may answer them
// (GET /api/v1/access-requests, R10). The server checks the approver again
// on every answer, and a request someone else answered first comes back as
// 409 with who answered it.
const REQUEST_ANSWERED_DAYS = 7;
// The 409s that close a request as expired, in words.
const REQUEST_ENDED = {
  REQUESTER_UNAVAILABLE: 'Not approved. Their account is turned off, so the request is closed.',
  INVITATION_ENDED: 'Not approved. The invitation has ended, so the request is closed.',
  PROJECT_ARCHIVED: 'Not approved. The project is archived, so the request is closed.',
};
const requesterName = (req) => req.name || req.email;

/** What a request asks for, as the Asks for column says it. */
function requestAsksFor(req, workspace) {
  if (req.kind === 'join') return `Join ${workspace}`;
  if (req.kind === 'switch') {
    return `Use this account for ${req.invitation?.maskedEmail ?? 'another address'}’s invitation${req.project ? ` (${req.project.name})` : ''}`;
  }
  const verb = req.role === 'editor' ? 'Edit' : req.role === 'manager' ? 'Manage' : 'View';
  const via = req.session ? ` (from the ${req.session.name ? `${req.session.name} link` : 'session link'})` : '';
  return `${verb} ${req.project?.name ?? 'a project'}${via}`;
}

/** How a request was answered, for a row whose actions are done. */
function requestAnswer(r) {
  if (!r) return 'Someone else already answered this request.';
  const who = r.answeredBy?.name ?? 'Someone';
  const at = r.answeredAt ? ` ${relTime(r.answeredAt)}` : '';
  switch (r.status) {
    case 'approved': return `${who} approved this${at}${r.answerRole ? ` as ${projectRoleLabel(r.answerRole)}` : ''}`;
    case 'declined': return `${who} declined this${at}`;
    case 'withdrawn': return `They withdrew this${at}`;
    case 'superseded': return `They got access another way${at}`;
    case 'expired': return 'Expired before anyone answered';
    default: return 'Waiting';
  }
}

/** The Requests card at the top of People, or null when there is nothing
 *  to show: no request to answer and no permission to invite. */
async function requestsSection(canInvite, focusRequestId = '') {
  const since = new Date(Date.now() - REQUEST_ANSWERED_DAYS * 86_400_000).toISOString();
  let open;
  let answered;
  let orgConfig;
  try {
    [open, answered, orgConfig] = await Promise.all([
      api('/api/v1/access-requests?status=open').then((r) => r.requests ?? []),
      api(`/api/v1/access-requests?status=answered&since=${encodeURIComponent(since)}`).then((r) => r.requests ?? []).catch(() => []),
      orgConfigSoon(),
    ]);
  } catch (e) {
    // 404: a server without request routes. Without user.invite the card is
    // only for requests, so a failure hides it.
    if (e.status === 404 || !canInvite) return null;
    return el('div', { class: 'card' }, el('h2', {}, 'Requests'), el('p', { class: 'form-err', role: 'status' }, e.message));
  }
  if (!open.length && !answered.length && !canInvite) return null;
  const ctx = inviteContext(null, orgConfig);
  // Approving a join can also add the person to a project the approver
  // manages; the list loads only when a join request is waiting.
  const manageable = open.some((r) => r.kind === 'join')
    ? await api('/api/v1/projects').then((r) => (r.projects ?? []).filter((p) => p.myRole === 'manager' || p.myRole === 'owner')).catch(() => [])
    : [];

  open.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  answered = answered.filter((r) => !r.answeredAt || r.answeredAt >= since)
    .sort((a, b) => String(b.answeredAt ?? '').localeCompare(String(a.answeredAt ?? '')));
  let waiting = open.length;
  const count = el('span', { class: 'muted' });
  const syncCount = () => {
    count.textContent = waiting ? ` (${waiting} waiting)` : '';
    count.dispatchEvent(new CustomEvent('requests-count', { bubbles: true, detail: waiting }));
  };
  syncCount();
  const resultHost = el('div');

  const roleSelect = (label, selected) => el('select', { 'aria-label': label },
    ...ctx.projectRoles.map((r) => el('option', { value: r, ...(r === selected ? { selected: 'selected' } : {}) }, projectRoleLabel(r))));
  const whoCell = (req) => el('td', { title: req.email },
    el('div', {}, requesterName(req)),
    req.name ? [' ', el('div', { class: 'muted' }, req.email)] : null,
    req.provider ? [' ', el('span', { class: 'chip' }, req.provider)] : null);
  const asksCell = (req) => el('td', {}, requestAsksFor(req, ctx.workspace),
    req.kind === 'switch'
      ? [' ', el('p', { class: 'sub flush' }, `Someone with the invitation for ${req.invitation?.maskedEmail ?? 'another address'} signed in as ${req.email}. Approve only if you know the address belongs to the same person.`)]
      : null);
  const askedCell = (req) => el('td', { 'data-sort': req.createdAt ?? '', title: when(req.createdAt) }, relTime(req.createdAt));

  /** After an approved join or switch the person has no account to tell
   *  them, so the approver gets the message to send. */
  function showApproved(req, r) {
    if (req.kind === 'project' || r.outcome === 'added') return;
    const text = r.message?.text || (r.invitation ? inviteMessage({ ...r.invitation, link: r.link ?? r.invitation.link }, ctx) : '');
    if (!text) return;
    const out = el('div');
    resultHost.replaceChildren(el('div', { class: 'card mint-out' },
      el('p', { class: 'flush' }, `Approved. Tell ${req.email}:`),
      el('p', { class: 'mono url-line', style: 'white-space:pre-line' }, text),
      el('p', { class: 'flush' }, copyMessageButton(() => text, out, 'Message copied')),
      out));
    scrollIntoViewMotionSafe(resultHost);
  }

  function openRow(req) {
    const cell = el('td');
    const err = errSpan();
    const name = requesterName(req);
    const roleSel = req.kind === 'project'
      ? roleSelect(`Role for ${name}`, ctx.projectRoles.includes(req.role) ? req.role : ctx.projectRoles[0])
      : null;
    const projectSel = req.kind === 'join' && manageable.length
      ? el('select', { 'aria-label': `Also add ${name} to a project` },
          el('option', { value: '' }, 'No project'),
          ...manageable.map((p) => el('option', { value: p.id }, p.name)))
      : null;
    const joinRoleSel = projectSel
      ? roleSelect(`Project role for ${name}`, ctx.projectRoles.includes('editor') ? 'editor' : ctx.projectRoles[0])
      : null;
    if (joinRoleSel) {
      joinRoleSel.disabled = true;
      projectSel.addEventListener('change', () => { joinRoleSel.disabled = !projectSel.value; });
    }
    const settle = (node) => {
      cell.replaceChildren(node);
      waiting = Math.max(0, waiting - 1);
      syncCount();
    };
    const answer = async (verb) => {
      err.textContent = '';
      approveBtn.disabled = true;
      declineBtn.disabled = true;
      const body = verb === 'decline' ? {}
        : roleSel ? { role: roleSel.value }
          : projectSel?.value ? { projectId: projectSel.value, role: joinRoleSel.value } : {};
      try {
        const r = await api(`/api/v1/access-requests/${encodeURIComponent(req.id)}/${verb}`, { method: 'POST', body });
        settle(el('span', {}, requestAnswer(r.request ?? { status: verb === 'approve' ? 'approved' : 'declined' })));
        if (verb === 'approve') showApproved(req, r);
        toast(verb === 'approve' ? `Approved the request from ${name}` : `Declined the request from ${name}`);
      } catch (e) {
        if (e.status === 409 && e.code === 'ALREADY_ANSWERED') {
          settle(el('span', {}, requestAnswer(e.body?.error?.request ?? e.body?.request ?? null)));
        } else if (e.status === 409 && REQUEST_ENDED[e.code]) {
          settle(el('span', { class: 'form-err', role: 'status' }, REQUEST_ENDED[e.code]));
        } else {
          err.textContent = e.message;
          approveBtn.disabled = false;
          declineBtn.disabled = false;
        }
      }
    };
    const approveBtn = el('button', { type: 'button', class: 'primary', onclick: () => answer('approve') }, 'Approve');
    const declineBtn = el('button', { type: 'button', onclick: () => answer('decline') }, 'Decline');
    cell.append(...spaced([roleSel, projectSel, joinRoleSel, approveBtn, declineBtn]), err);
    return el('tr', {
      'data-request-id': req.id,
      class: focusRequestId && req.id === focusRequestId ? 'is-focused-item' : null,
      ...(focusRequestId && req.id === focusRequestId ? { 'data-doc-anchor': 'true' } : {}),
    }, whoCell(req), asksCell(req), el('td', {}, req.note ?? ''), askedCell(req), cell);
  }
  const answeredRow = (req) => el('tr', {}, whoCell(req), asksCell(req), el('td', {}, req.note ?? ''), askedCell(req),
    el('td', {}, requestAnswer(req)));

  const columns = (last) => ['Who', 'Asks for', 'Note', { label: 'Asked', sort: 'date' }, last];
  return el('div', { class: 'card stack', 'data-waiting': open.length },
    el('h2', { class: 'flush' }, 'Requests', count),
    resultHost,
    open.length
      ? dataTable(columns({ label: 'Actions', sort: false }), open.map(openRow), { sortable: true })
      : el('p', { class: 'empty' }, 'No requests waiting.'),
    answered.length
      ? el('details', { class: 'ov-section' },
          el('summary', {}, el('span', { class: 'detail-h section-h' }, `Answered (${answered.length})`)),
          dataTable(columns('Answer'), answered.map(answeredRow), { sortable: true }))
      : null);
}

export async function viewUsers(main, params) {
  const state = { q: '', prefix: '', role: '', group: '', status: '', sort: 'name', dir: 'asc', page: 1, pageSize: 50 };
  const buildQuery = () => {
    const p = new URLSearchParams();
    for (const k of ['q', 'prefix', 'role', 'group', 'status', 'sort', 'dir']) if (state[k]) p.set(k, state[k]);
    p.set('page', String(state.page));
    p.set('pageSize', String(state.pageSize));
    return p.toString();
  };

  // First load throws to route() so a non-admin gets the clean 403 view; the
  // group registry is best-effort (it drives the group filter + local editor).
  const [groupsResp, firstData] = await Promise.all([
    api('/api/v1/groups').catch(() => ({ groups: [] })),
    api(`/api/v1/users?${buildQuery()}`),
  ]);
  let allGroups = groupsResp.groups ?? [];
  const localGroups = () => allGroups.filter((g) => g.source === 'local');

  // The tool list (per-user grant picker) is fetched lazily on first detail open.
  let toolsCache = null;
  const loadTools = async () => (toolsCache ??= (await api('/api/v1/policy/tools').catch(() => ({ tools: [] }))).tools ?? []);

  // ── filter controls — OUTSIDE the results container so they keep focus ──────
  const searchInput = el('input', { type: 'search', placeholder: 'Search name or email…', value: state.q, 'aria-label': 'Search people' });
  let debounce = null;
  searchInput.oninput = () => {
    clearTimeout(debounce);
    debounce = setTimeout(() => { state.q = searchInput.value.trim(); state.page = 1; refetch(); }, 250);
  };
  const filterSel = (key, ...opts) => {
    const sel = el('select', {}, ...opts);
    sel.value = state[key];
    sel.onchange = () => { state[key] = sel.value; state.page = 1; syncFiltersLabel(); refetch(); };
    return sel;
  };
  const roleSel = filterSel('role', el('option', { value: '' }, 'Any role'), ...ROLE_CHOICES.map((r) => el('option', { value: r }, r)));
  // Groups can be many → a searchable combobox rather than a long <select>.
  const groupBox = searchSelect(allGroups.map((g) => ({ value: g.name, label: g.name })),
    { placeholder: 'Any group', value: state.group, onchange: (v) => { state.group = v; state.page = 1; syncFiltersLabel(); refetch(); } });
  const statusSel = filterSel('status', el('option', { value: '' }, 'Any status'),
    el('option', { value: 'active' }, 'Active'), el('option', { value: 'disabled' }, 'Disabled'));

  // Progressive disclosure: Search is the everyday control and stays visible;
  // the narrower filters fold away, with the summary carrying an active count
  // so hidden state is never invisible state.
  const filtersLabel = el('span', { class: 'detail-h section-h' }, 'Filters');
  const syncFiltersLabel = () => {
    const n = ['role', 'group', 'status'].filter((k) => state[k]).length;
    filtersLabel.textContent = n ? `Filters (${n} active)` : 'Filters';
  };
  syncFiltersLabel();
  const filters = el('div', { class: 'card users-filters' },
    el('div', { class: 'formrow' },
      field('Search', searchInput)),
    el('details', { class: 'ov-section filters-more' },
      el('summary', {}, filtersLabel),
      el('div', { class: 'formrow' },
        field('Role', roleSel),
        field('Group', groupBox.node),
        field('Status', statusSel))));

  // '/' focuses search from anywhere in the directory (self-removing once the
  // view is torn down — the input is no longer connected).
  const onSlash = (e) => {
    if (!searchInput.isConnected) { document.removeEventListener('keydown', onSlash); return; }
    if (e.key !== '/' || e.defaultPrevented) return;
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
    e.preventDefault();
    searchInput.focus();
    searchInput.select();
  };
  document.addEventListener('keydown', onSlash);
  searchInput.title = 'Press / to focus';

  // ── jump-to-letter — server-side prefix filter, composes with everything
  // above. At thousands of people this is the fast path to a name you can
  // see in your head but can't quite spell for search. '#' catches names
  // that don't start with a–z (digits, CJK, …).
  const alphaBtns = new Map();
  const syncAlpha = () => {
    for (const [val, b] of alphaBtns) {
      const on = state.prefix === val;
      b.setAttribute('aria-pressed', String(on));
      b.classList.toggle('active', on);
    }
  };
  const alphaBtn = (val, text) => {
    const b = el('button', {
      type: 'button', class: 'alpha-btn',
      'aria-label': val === '' ? 'All names' : val === '#' ? 'Names not starting with a letter' : `Names starting with ${text}`,
      onclick: () => { state.prefix = state.prefix === val ? '' : val; state.page = 1; syncAlpha(); refetch(); },
    }, text);
    alphaBtns.set(val, b);
    return b;
  };
  const alphaBar = el('div', { class: 'alpha-bar', role: 'group', 'aria-label': 'Jump to names starting with' },
    alphaBtn('', 'All'),
    ...Array.from({ length: 26 }, (_, i) => alphaBtn(String.fromCharCode(97 + i), String.fromCharCode(65 + i))),
    alphaBtn('#', '#'));
  syncAlpha();

  const results = el('div', { class: 'stack' });
  const detailHost = el('div', { class: 'stack' });

  // Sortable column header — reuses dataTable by passing a button NODE as the
  // header label (th() appends whatever label it's given).
  const sortBtn = (label, key) => {
    const active = state.sort === key;
    return el('button', {
      class: `col-sort${active ? ' active' : ''}`,
      'aria-label': `Sort by ${label}${active ? (state.dir === 'asc' ? ', ascending' : ', descending') : ''}`,
      onclick: () => {
        if (state.sort === key) state.dir = state.dir === 'asc' ? 'desc' : 'asc';
        else { state.sort = key; state.dir = 'asc'; }
        state.page = 1;
        refetch();
      },
    }, label, active ? el('span', { class: 'sort-caret', 'data-dir': state.dir === 'asc' ? 'asc' : 'desc', 'aria-hidden': 'true' }) : null);
  };

  function userRow(u) {
    const open = () => openDetail(u);
    // Name is a real link for keyboard access; the whole row is a mouse target.
  const nameLink = el('a', { class: 'link-btn', href: '#/users', onclick: (e) => { e.preventDefault(); e.stopPropagation(); open(); } }, u.name);
    return el('tr', { class: 'row-click', onclick: open },
      el('td', {}, el('div', { class: 'invite-account' },
        el('span', { class: 'invite-avatar', 'aria-hidden': 'true' }, initialsOf(u.name, u.email)),
        nameLink), u.disabled ? el('span', { class: 'status revoked', style: 'margin-left:8px' }, 'disabled') : null),
      el('td', { title: u.email }, u.email),
      el('td', {}, u.title ?? '—'),
      el('td', {}, el('span', { class: 'chip' }, u.role)),
      el('td', { title: u.groups.join(', ') }, u.groups.length ? u.groups.map(groupLabel).join(', ') : '—'),
      el('td', {}, when(u.lastSeenAt)));
  }

  function renderResults(data) {
    const { users, total, page, pageSize } = data;
    const start = total === 0 ? 0 : (page - 1) * pageSize + 1;
    const end = Math.min(total, page * pageSize);
    announce(`${fmt(total)} ${total === 1 ? 'person' : 'people'} match`);

    const pageSizeSel = el('select', { 'aria-label': 'People per page' },
      ...[25, 50, 100, 200].map((n) => el('option', { value: n, selected: n === pageSize ? 'selected' : null }, `${n} / page`)));
    pageSizeSel.onchange = () => { state.pageSize = Number(pageSizeSel.value); state.page = 1; refetch(); };
    const prevBtn = el('button', { disabled: page <= 1 ? 'true' : null, onclick: () => { state.page = page - 1; refetch(); } }, '‹ Prev');
    const nextBtn = el('button', { disabled: end >= total ? 'true' : null, onclick: () => { state.page = page + 1; refetch(); } }, 'Next ›');

    const mobileSort = el('select', { class: 'tbl-sort-mobile', 'aria-label': 'Sort people', onchange: event => {
      [state.sort, state.dir] = event.target.value.split(':'); state.page = 1; refetch();
    } }, ...[['name', 'Name'], ['email', 'Email'], ['role', 'Role'], ['lastSeen', 'Last seen']].flatMap(([key, label]) =>
      ['asc', 'desc'].map(dir => el('option', { value: `${key}:${dir}` }, `${label} · ${dir === 'asc' ? 'ascending' : 'descending'}`))));
    mobileSort.value = `${state.sort}:${state.dir}`;
    results.replaceChildren(el('div', { class: 'card' },
      el('div', { class: 'list-bar' },
        el('h2', { class: 'flush' }, 'People'),
        el('span', { class: 'muted' }, total ? `${fmt(start)}–${fmt(end)} of ${fmt(total)}` : 'no matches')),
      mobileSort,
      users.length
        ? dataTable(
            [{ label: sortBtn('Name', 'name') }, { label: sortBtn('Email', 'email') }, 'Title',
              { label: sortBtn('Role', 'role') }, 'Groups', { label: sortBtn('Last seen', 'lastSeen') }],
            users.map(userRow),
            // The directory is server-paged/-sorted/-searched (it can hold
            // thousands of people) — client QoL here would double the controls.
            { sortable: false, filter: false, paginate: false })
        : el('p', { class: 'empty' }, 'No people match these filters.'),
      el('div', { class: 'pager' }, prevBtn, pageSizeSel, nextBtn)));
  }

  // Re-fetch guard: a superseded (stale) response must never overwrite a newer
  // one — each fetch takes a sequence number and only the latest renders.
  let reqSeq = 0;
  async function refetch() {
    const seq = ++reqSeq;
    try {
      const data = await api(`/api/v1/users?${buildQuery()}`);
      if (seq === reqSeq) renderResults(data);
    } catch (e) {
      if (seq === reqSeq) results.replaceChildren(el('div', { class: 'card' }, el('p', { class: 'form-err', role: 'status' }, e.message)));
    }
  }

  // ── account inspector ──────────────────────────────────────────────────────
  // The web shell uses native dialog for modal focus containment. The console
  // follows that lifecycle without pulling its router/build into this shell.
  let activeDetail = null;
  async function openDetail(initialU) {
    activeDetail?.close(false, true);
    const opener = document.activeElement;
    let u = initialU, grants = [], identities = null, password = null;
    let closed = false, activeTab = 'overview', savingGroups = false;
    let groupDraft = new Set(u.localGroups ?? []), newGroupDraft = '';
    let tabs;
    const dialog = el('dialog', { class: 'detail-sheet', 'aria-label': `Account: ${u.name}` });
    const content = el('div', { class: 'account-content' });
    const footer = el('div', { class: 'account-footer', hidden: 'true' });
    const heading = el('h2', { class: 'flush', tabindex: '-1' }, u.name);
    const closeButton = el('button', { type: 'button', 'aria-label': 'Close account', onclick: () => requestClose() }, 'Close');
    const header = el('div', { class: 'account-header' },
      el('span', { class: 'invite-avatar account-avatar', 'aria-hidden': 'true' },
        initialsOf(u.name, u.email)),
      el('div', { class: 'account-title' }, el('span', { class: 'account-eyebrow' }, 'Account'), heading,
        el('p', { class: 'sub flush' }, u.email)), closeButton);
    const isCurrent = () => !closed && activeDetail?.dialog === dialog && detailHost.isConnected;
    const groupsDirty = () => groupDraft.size !== (u.localGroups ?? []).length || (u.localGroups ?? []).some(name => !groupDraft.has(name));
    const closeDetail = (restoreFocus = true, immediate = false) => {
      if (closed) return;
      closed = true;
      window.removeEventListener('hashchange', onNavigate);
      if (activeDetail?.dialog === dialog) activeDetail = null;
      if (activeAccountInspector?.dialog === dialog) setActiveAccountInspector(null);
      const notification = dialog.querySelector('#toast');
      if (notification) document.body.append(notification);
      document.documentElement.classList.remove('account-inspector-open');
      const finish = () => {
        if (dialog.open) dialog.close();
        dialog.remove();
        if (restoreFocus && !activeDetail && opener?.isConnected) opener.focus();
      };
      if (immediate || !dialog.open || typeof dialog.animate !== 'function' || consoleReducedMotion()) {
        finish();
        return;
      }
      const mobile = typeof matchMedia === 'function' && matchMedia('(max-width: 700px)').matches;
      const outTransform = mobile ? 'translateY(100%)' : 'translateX(100%)';
      const easing = (typeof getComputedStyle === 'function' && getComputedStyle(dialog).getPropertyValue('--ease-in').trim())
        || 'cubic-bezier(.64, 0, .78, 0)';
      dialog.classList.add('is-closing');
      try {
        const anim = dialog.animate(
          [{ transform: 'translate3d(0, 0, 0)' }, { transform: outTransform }],
          { duration: 140, easing, fill: 'forwards' },
        );
        if (anim?.finished && typeof anim.finished.then === 'function') anim.finished.then(finish, finish);
        else finish();
      } catch {
        finish();
      }
    };
    const requestClose = (afterClose = closeDetail) => {
      if (savingGroups) { announce('Wait for the local groups to finish saving.'); return; }
      if (!groupsDirty() && !newGroupDraft.trim()) { afterClose(); return; }
      footer.hidden = false;
      const keep = el('button', { type: 'button', onclick: () => { updateDraftNotice(); tabs?.select('access', true); } }, 'Keep editing');
      footer.replaceChildren(el('p', { class: 'flush', role: 'status' }, 'Discard your unsaved group changes?'),
        el('div', { class: 'account-footer-actions' }, keep,
          el('button', { type: 'button', class: 'danger', onclick: () => afterClose() }, 'Discard changes')));
      keep.focus();
    };
    const updateDraftNotice = () => {
      footer.hidden = !groupsDirty() && !newGroupDraft.trim();
      footer.replaceChildren(el('p', { class: 'flush', role: 'status' }, savingGroups ? 'Saving local groups…' : 'Unsaved group changes'),
        el('button', { type: 'button', onclick: () => tabs?.select('access', true) }, 'Review changes'));
    };
    // Removing a route closes its inspector, including while detail reads or
    // mutations are in flight. Their late replies cannot reopen an old account.
    const openedHash = location.hash;
    const onNavigate = () => {
      if (location.hash !== openedHash && !groupsDirty() && !newGroupDraft.trim() && !savingGroups) closeDetail(false, true);
    };
    window.addEventListener('hashchange', onNavigate);
    dialog.addEventListener('cancel', event => { event.preventDefault(); requestClose(); });
    dialog.addEventListener('close', () => closeDetail());
    dialog.addEventListener('click', event => {
      if (event.target !== dialog) return;
      const rect = dialog.getBoundingClientRect();
      if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) requestClose();
    });
    activeDetail = { dialog, close: closeDetail };
    setActiveAccountInspector({ dialog, close: closeDetail, isDirty: () => groupsDirty() || !!newGroupDraft.trim(),
      isBusy: () => savingGroups, requestDiscard: requestClose });
    content.append(loadingCard(`account details for ${u.name}`));
    dialog.append(header, content, footer, el('div', { class: 'sr-only sheet-live', 'aria-live': 'polite' }));
    detailHost.replaceChildren(dialog);
    document.documentElement.classList.add('account-inspector-open');
    dialog.showModal();
    heading.focus();
    const [tools, grantReply, signIns] = await Promise.all([
      loadTools(), api('/api/v1/grants').catch(() => null),
      api(`/api/v1/users/${encodeURIComponent(u.id)}/identities`).catch(() => null),
    ]);
    if (!isCurrent()) return;
    grants = grantReply?.grants ?? [];
    identities = signIns?.identities ?? null; password = signIns?.password ?? null;
    renderDetail();

    function renderDetail() {
      if (!isCurrent()) return;
      heading.textContent = u.name;
      const previousFocus = dialog.contains(document.activeElement) ? document.activeElement : null;
      const focusLabel = previousFocus?.getAttribute('aria-label') || previousFocus?.textContent;
      tabs = sectionTabs('Account', [
        { id: 'overview', label: 'Overview', content: identityBlock() },
        { id: 'access', label: 'Groups & tools', count: (u.groups ?? []).length,
          content: el('div', { class: 'stack' },
            el('section', {}, el('h3', {}, 'Group membership'), groupsBlock()),
            el('section', {},
              headingWithTip('h3', 'Individual tool access', 'Give this person one tool their groups do not see. Their groups stay as they are.'),
              toolAccessBlock())) },
        { id: 'security', label: 'Sign-in & security',
          content: el('div', { class: 'stack' }, ...(password ? [passwordBlock()] : []),
            ...(identities ? [el('section', {},
              headingWithTip('h3', `Linked sign-ins (${identities.length})`,
                'The accounts this person signs in with. A new sign-in joins this person when its provider confirms the same email address, or when they add it from their own profile. Removing one stops it signing in as this person and signs this person out everywhere, so a session it opened ends too; if its provider confirms a matching email, its next sign-in can link it again. Removing an email and password sign-in deletes the password: it works again only after a new password link.'),
              signInsBlock())] : []), lockoutBlock()) },
      ], activeTab, id => { activeTab = id; });
      content.replaceChildren(tabs.element);
      updateDraftNotice();
      // A save replaces controls, so return keyboard users to the same action
      // or the current tab instead of leaving focus on the document body.
      if (previousFocus && !previousFocus.isConnected) {
        const candidate = [...dialog.querySelectorAll('button, input, select')].find(node =>
          !node.closest('[hidden]') && (node.getAttribute('aria-label') || node.textContent) === focusLabel);
        if (candidate && !candidate.disabled) candidate.focus(); else tabs.select(activeTab, true);
      }
    }

    function identityBlock() {
      const cell = (label, value) => el('div', { class: 'idy' }, el('div', { class: 'idy-l' }, label), el('div', { class: 'idy-v' }, value));
      return el('div', { class: 'stack' },
        el('div', { class: 'idy-grid' },
          cell('Name', u.name),
          cell('Email', u.email),
          cell('Title', u.title ?? '—'),
          cell('Role', el('span', { class: 'chip' }, u.role)),
          cell('Account access', el('span', { class: `status ${u.disabled ? 'revoked' : 'live'}` }, u.disabled ? 'Disabled' : 'Active')),
          cell('Account ID', el('div', { class: 'stack' }, el('span', { class: 'mono' }, u.id), copyButton(() => u.id, 'Copy ID'))),
          cell('Last seen', when(u.lastSeenAt)),
          ...(password ? [cell('Password', password.set ? (password.lockedUntil ? 'Set, locked' : 'Set') : 'Not set')] : [])),
        el('p', { class: 'sub', style: 'margin:8px 0 0' }, `${idpName()} manages name, email, title and role. Role follows group membership.`));
    }

    // Email and password: a one-time link to set or replace this person's
    // password, for the address that holds it (else the account's own).
    function passwordBlock() {
      const err = errSpan();
      const out = el('div');
      const btn = el('button', { type: 'button', onclick: async () => {
        err.textContent = '';
        btn.disabled = true;
        try { await issuePasswordLink(password.email, password.set ? 'reset' : 'setup', out); } catch (e) { err.textContent = e.message; }
        btn.disabled = false;
      } }, 'Copy password link');
      // Ten wrong passwords in a row lock it for a while; anyone can cause
      // that by guessing, so an admin can lift it without a new password.
      const unlock = password.lockedUntil
        ? el('button', { type: 'button', onclick: async () => {
            err.textContent = '';
            unlock.disabled = true;
            try {
              await api(`/api/v1/users/${encodeURIComponent(u.id)}/password/unlock`, { method: 'POST' });
              password = { ...password, lockedUntil: undefined };
              announce('Password unlocked');
              renderDetail();
            } catch (e) { err.textContent = e.message; unlock.disabled = false; }
          } }, 'Unlock')
        : null;
      return el('div', { class: 'stack' },
        el('p', { class: 'sub flush' }, password.set
          ? `Signs in with a password as ${password.email}. A new link lets them choose another; the current password keeps working until they do, and setting a new one signs them out everywhere.`
          : `No password yet. A link lets them set one and sign in as ${password.email}.`),
        password.lockedUntil
          ? el('p', { class: 'form-err flush', role: 'status' }, `Locked after too many wrong passwords, until ${when(password.lockedUntil)}.`)
          : null,
        el('p', { class: 'flush' }, btn, unlock ? ' ' : null, unlock),
        out, err);
    }

    // One person, many sign-ins: each IdP account linked to this person, and
    // a way to remove one. The sign-in the account was created with, and the
    // last one, cannot be removed (the server says which in unlinkBlocked).
    function signInsBlock() {
      const err = errSpan();
      const isPassword = (i) => (authConfig?.providers ?? []).some((p) => p.kind === 'password' && p.id === i.idp);
      const rows = identities.map((i) => {
        let action;
        if (i.canUnlink) {
          // Removing the password sign-in deletes the password itself, so
          // the confirm says so.
          action = armConfirmButton({ class: 'danger' }, 'Remove', isPassword(i) ? 'Really remove their password?' : 'Really remove?', async (disarm) => {
            err.textContent = '';
            action.disabled = true;
            try {
              await api(`/api/v1/users/${encodeURIComponent(u.id)}/identities/${encodeURIComponent(i.idp)}/${encodeURIComponent(i.subjectHash)}`, { method: 'DELETE' });
              identities = identities.filter((x) => x !== i);
              if (isPassword(i) && password) password = { ...password, set: false, lockedUntil: undefined };
              announce(isPassword(i) ? 'Password removed' : `${i.displayName} sign-in removed`);
              renderDetail();
            } catch (e) { err.textContent = e.message; action.disabled = false; disarm(); }
          });
        } else {
          action = el('span', { class: 'muted' }, i.unlinkBlocked === 'account' ? 'Created the account' : 'Only sign-in');
        }
        return el('tr', {},
          el('td', {}, i.displayName),
          el('td', {}, i.email ?? '—', i.email && !i.emailVerified ? el('span', { class: 'muted' }, ' (not verified)') : null),
          el('td', {}, i.lastLoginAt ? when(i.lastLoginAt) : 'never'),
          el('td', {}, action));
      });
      return el('div', { class: 'stack' },
        identities.length
          ? dataTable(['Provider', 'Email', 'Last sign-in', { label: 'Actions', w: '1%' }], rows)
          : el('p', { class: 'empty' }, 'No sign-ins recorded yet. One appears after this person next signs in.'),
        err);
    }

    function groupsBlock() {
      const err = errSpan();
      const idp = u.idpGroups ?? [];
      const checkedSet = groupDraft;
      const entries = localGroups().map((g) => {
        const cb = el('input', { type: 'checkbox', ...(checkedSet.has(g.name) ? { checked: 'checked' } : {}) });
        cb.addEventListener('change', () => { if (cb.checked) groupDraft.add(g.name); else groupDraft.delete(g.name); saveBtn.disabled = !groupsDirty(); updateDraftNotice(); });
        return { name: g.name, cb, node: el('label', { class: 'chk' }, cb, el('span', { title: g.name }, groupLabel(g.name)), g.description && !programmeGroupNames.has(g.name) ? el('span', { class: 'muted' }, ` · ${g.description}`) : null) };
      });

      const saveBtn = el('button', { class: 'primary', onclick: async () => {
        err.textContent = '';
        saveBtn.disabled = true; savingGroups = true; updateDraftNotice();
        const groups = [...groupDraft];
        try {
          u = await api(`/api/v1/users/${u.id}/local-groups`, { method: 'PUT', body: { groups } });
          groupDraft = new Set(u.localGroups ?? []); savingGroups = false;
          toast('Local groups saved');
          renderDetail();  // reflect the recomputed effective groups + role
          refetch();       // the list's Groups/Role columns show the effective set
        } catch (e) { err.textContent = e.message; saveBtn.disabled = false; savingGroups = false; updateDraftNotice(); }
      } }, 'Save local groups');
      saveBtn.disabled = !groupsDirty();

      // 'New local group' affordance (admin) — POST /api/v1/groups, then it
      // becomes an option here and in the group filter without a full reload.
      const newName = el('input', { placeholder: 'brand', value: newGroupDraft, 'aria-label': 'New local group name',
        oninput: event => { newGroupDraft = event.target.value; updateDraftNotice(); } });
      const newErr = errSpan();
      const addBtn = el('button', { onclick: async () => {
        const name = newName.value.trim();
        if (!name) { newErr.textContent = 'Name the group.'; return; }
        newErr.textContent = '';
        addBtn.disabled = true;
        try {
          const g = await api('/api/v1/groups', { method: 'POST', body: { name } });
          allGroups = [...allGroups, g].sort((a, b) => a.name.localeCompare(b.name));
          // The People filter's group search offers it at once too, as an
          // exact match (not a partial one that could snap to a longer name).
          groupBox.add({ value: g.name, label: g.name });
          newName.value = ''; newGroupDraft = '';
          announce(`Local group ${g.name} created`);
          renderDetail();
        } catch (e) { newErr.textContent = e.message; addBtn.disabled = false; }
      } }, 'Create');

      return el('div', { class: 'stack' },
        el('div', { class: 'gr-split' },
          el('div', {},
            el('div', { class: 'gr-label' }, 'IdP groups ', el('span', { class: 'muted' }, `· Managed by ${idpName()}`)),
            idp.length ? el('div', { class: 'chips' }, ...idp.map((g) => el('span', { class: 'chip' }, g))) : el('span', { class: 'muted' }, 'none')),
          el('div', {},
            el('div', { class: 'gr-label' }, 'Local groups ', el('span', { class: 'muted' }, '· editable')),
            entries.length
              ? el('div', { class: 'chk-list' }, ...entries.map((e) => e.node))
              : el('span', { class: 'muted' }, 'No local groups defined yet.'),
            el('p', {}, saveBtn), err)),
        el('div', { class: 'formrow newgrp' },
          field('New local group', newName),
          el('div', {}, addBtn)),
        newErr);
    }

    function toolAccessBlock() {
      const err = errSpan();
      const principal = `user:${u.id}`;
      const toolGrants = grants.filter((g) => g.principal === principal && g.action === 'tool.use' && g.effect === 'allow');
      const grantedIds = new Set(toolGrants.map((g) => g.resource.replace(/^tool:/, '')));

      const grantRows = toolGrants.map((g) => {
        const toolId = g.resource.replace(/^tool:/, '');
        const tool = tools.find((t) => t.id === toolId);
        const rm = armConfirmButton({ class: 'danger' }, 'Stop offering download', 'Stop this download?', async (disarm) => {
          err.textContent = '';
          rm.disabled = true;
          try {
            await api('/api/v1/grants', { method: 'DELETE', body: { principal, action: 'tool.use', resource: g.resource, effect: 'allow' } });
            grants = grants.filter((x) => !(x.principal === principal && x.action === 'tool.use' && x.resource === g.resource && x.effect === 'allow'));
            announce('Tool access removed');
            renderDetail();
          } catch (e) { err.textContent = e.message; rm.disabled = false; disarm(); }
        });
        return el('tr', {},
          el('td', {}, tool ? tool.name : toolId, el('div', { class: 'muted mono' }, toolId)),
          el('td', {}, rm));
      });

      const options = tools.filter((t) => !grantedIds.has(t.id));
      const toolSel = el('select', { 'aria-label': 'Tool to grant' }, ...options.map((t) => el('option', { value: t.id }, `${t.name} (${t.id})`)));
      const addBtn = el('button', { class: 'primary', onclick: async () => {
        err.textContent = '';
        addBtn.disabled = true;
        const resource = `tool:${toolSel.value}`;
        try {
          const r = await api('/api/v1/grants', { method: 'POST', body: { principal, action: 'tool.use', resource, effect: 'allow' } });
          grants = [...grants, r.grant ?? { principal, action: 'tool.use', resource, effect: 'allow' }];
          announce('Tool access granted');
          renderDetail();
        } catch (e) { err.textContent = e.message; addBtn.disabled = false; }
      } }, 'Grant access');

      return el('div', { class: 'stack' },
        toolGrants.length
          ? dataTable(['Tool', { label: 'Actions', w: '1%' }], grantRows)
          : el('p', { class: 'empty' }, 'This person sees only their groups’ tools.'),
        options.length
          ? el('div', { class: 'formrow newgrp' }, field('Add tool', toolSel), el('div', {}, el('label', {}, ' '), addBtn))
          : (tools.length ? el('p', { class: 'muted' }, 'Every tool is already granted individually.') : el('p', { class: 'muted' }, 'No tools available to grant.')),
        err);
    }

    function lockoutBlock() {
      const err = errSpan();
      const btn = armConfirmButton(
        { class: u.disabled ? 'primary' : 'danger' },
        u.disabled ? 'Re-enable access' : 'Disable access',
        u.disabled ? 'Really re-enable?' : 'Really disable?',
        async (disarm) => {
          err.textContent = '';
          btn.disabled = true;
          try {
            u = await api(`/api/v1/users/${u.id}/disabled`, { method: 'POST', body: { disabled: !u.disabled } });
            announce(u.disabled ? 'Access disabled' : 'Access re-enabled');
            renderDetail();
            refetch();
          } catch (e) { err.textContent = e.message; btn.disabled = false; disarm(); }
        });
      // "Sign out everywhere" — pre-expiry revocation without the lockout:
      // bumps the session epoch so every live session dies, but they can sign
      // back in immediately. Disabling already revokes on its own.
      const revokeErr = errSpan();
      const revokeBtn = armConfirmButton({}, 'Sign out everywhere', 'Really sign out?', async (disarm) => {
        revokeErr.textContent = '';
        revokeBtn.disabled = true;
        try {
          await api(`/api/v1/users/${u.id}/revoke-sessions`, { method: 'POST' });
          announce('Signed out everywhere');
        } catch (e) { revokeErr.textContent = e.message; }
        revokeBtn.disabled = false;
        disarm();
      });
      const devices = el('div', { class: 'stack' }, el('p', { class: 'muted' }, 'Loading where they are signed in…'));
      void deviceList(devices);
      return el('div', { class: 'stack' },
        el('h3', {}, 'Account access'),
        el('p', { style: 'margin:0 0 6px' },
          u.disabled ? el('span', { class: 'status revoked' }, 'disabled') : el('span', { class: 'status live' }, 'active'),
          el('span', { class: 'sub', style: 'margin:0 0 0 10px' }, u.disabled
            ? 'Locked out. Their sessions are refused. Re-enabling restores access.'
            : 'Disabling locks the account instantly and kills live sessions. Disabling an owner is owner-only.')),
        el('p', {}, btn, ' ', revokeBtn), err, revokeErr, devices);
    }

    /** Where the person is signed in, each with a button that signs out that one alone. */
    async function deviceList(host, focusHeading = false) {
      const path = `/api/v1/users/${encodeURIComponent(u.id)}/sessions`;
      const heading = el('h3', { tabindex: '-1' }, 'Signed in on');
      const listErr = errSpan();
      try {
        const { sessions } = await api(path);
        const rows = sessions.map((s) => {
          const end = armConfirmButton({ 'aria-label': `Sign out ${s.device}, last used ${when(s.lastSeenAt)}` }, 'Sign out', 'Really sign out?', async (disarm) => {
            listErr.textContent = '';
            end.disabled = true;
            try {
              await api(`${path}/${encodeURIComponent(s.id)}/end`, { method: 'POST' });
              announce(`${s.device} is signed out`);
              await deviceList(host, true);
            } catch (e) { listErr.textContent = e.message; end.disabled = false; disarm(); }
          });
          return el('tr', {}, el('td', {}, s.device, s.current ? el('span', { class: 'sub' }, ' (you, here)') : null),
            el('td', {}, when(s.startedAt)), el('td', {}, when(s.lastSeenAt)), el('td', {}, end));
        });
        host.replaceChildren(heading, rows.length
          ? dataTable(['Device', 'Signed in', 'Last used', { label: 'Actions', w: '1%' }], rows)
          : el('p', { class: 'empty' }, 'Not signed in anywhere. A device is listed once it is used after signing in.'), listErr);
        if (focusHeading) heading.focus();
      } catch (e) { host.replaceChildren(heading, el('p', { class: 'err' }, e.message)); }
    }
  }

  const hdr = await activityHeader('Sign-ins and account changes per day.', [
    { key: 'a', label: 'Sign-ins', match: ['auth.login'] },
    { key: 'b', label: 'Account changes', match: ['user.', 'group.'] },
  ]);
  // Invitations need user.invite (admin and owner by default, grantable).
  // Groups need grant.edit too; only an owner is offered IdP groups.
  const inviteGroups = !canAction('grant.edit') ? null
    : allGroups.filter((g) => g.source === 'local' || session?.user?.role === 'owner').map((g) => ({ name: g.name, source: g.source }));
  // Each task gets its own panel; requests keep a visible waiting count.
  const [invites, requests] = await Promise.all([
    canAction('user.invite') ? invitationsSection(inviteGroups) : null,
    requestsSection(canAction('user.invite'), params?.get?.('request') || ''),
  ]);
  const tabs = sectionTabs('People', [
    { id: 'directory', label: 'Directory', count: firstData.total, content: el('div', {}, filters, firstData.total > 50 ? alphaBar : null, results) },
    ...(invites ? [{ id: 'invitations', label: 'Invitations', content: invites }] : []),
    ...(requests ? [{ id: 'requests', label: 'Access requests', count: Number(requests.dataset.waiting), content: requests }] : []),
    ...(hdr ? [{ id: 'activity', label: 'Activity', content: hdr }] : []),
  ], params?.get?.('tab'));
  requests?.addEventListener('requests-count', event => tabs.setCount('requests', event.detail));
  const inviteButton = invites ? el('button', { class: 'primary page-action', type: 'button', onclick: () => {
    tabs.select('invitations');
    // The invite link comes first where the workspace has links; the email form is under it.
    const link = invites.querySelector('.invite-link-new button[type="submit"]');
    if (link) { link.focus(); return; }
    const compose = invites.querySelector('.invite-compose');
    if (compose) compose.open = true;
    invites.querySelector('textarea')?.focus();
  } }, navIcon('users'), 'Invite people') : null;
  main.replaceChildren(
    el('div', { class: 'page-heading' },
      headingWithTip('h1', 'People', 'Manage accounts, invitations and workspace access.'),
      inviteButton),
    tabs.element, detailHost);
  renderResults(firstData);
  // Deep link from the activity feed: #/users?focus=<id> opens that person.
  const focusId = params?.get?.('focus');
  if (focusId) {
    try { await openDetail(await api(`/api/v1/users/${encodeURIComponent(focusId)}`)); }
    catch { /* stale/removed user — the directory still renders */ }
  }
}

// ── copy-to-clipboard affordance ────────────────────────────────────────────
// Air-gapped: the async Clipboard API with an execCommand fallback, no external
// calls. Shared so any link surface can offer the same one-click copy.
export async function copyToClipboard(text) {
  try { await navigator.clipboard.writeText(text); return true; }
  catch {
    try {
      const ta = el('textarea', { style: 'position:fixed;top:-1000px;opacity:0' });
      ta.value = text; document.body.append(ta); ta.select();
      const ok = document.execCommand('copy'); ta.remove();
      return ok;
    } catch { return false; }
  }
}
export function copyButton(getText, label = 'Copy link') {
  const btn = el('button', { onclick: async () => {
    const ok = await copyToClipboard(getText());
    announce(ok ? 'Copied to clipboard' : 'Copy failed. Select the link and copy it by hand');
    btn.textContent = ok ? 'Copied' : 'Copy failed';
    setTimeout(() => { btn.textContent = label; }, 1600);
  } }, label);
  return btn;
}
