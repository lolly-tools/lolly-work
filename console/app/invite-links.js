/** Invite links: one address for a group chat that many people join through
 *  (server/src/access/join-links.ts). The card makes a link, copies it, and
 *  lists the links that are open. */
import { api, el, groupLabel, toast } from './page.js';
import { armConfirmButton, errSpan, field, headingWithTip } from './table.js';
import { copyMessageButton } from './people.js';
import { copyToClipboard } from './users.js';

const LINK_LASTS = [
  { value: '1', label: '24 hours' },
  { value: '7', label: '7 days' },
  { value: '30', label: '30 days' },
  { value: '90', label: '90 days' },
  { value: '365', label: '1 year' },
];
const LINK_PAUSED = {
  inviter: 'Paused. The person who made this link can no longer invite people.',
  groups: 'Paused. This link gives a group that links cannot give now.',
  invitations: 'Paused. This workspace does not accept invitations now.',
};
const linkOr = (names) => (names.length < 2 ? names[0] ?? '' : `${names.slice(0, -1).join(', ')} or ${names.at(-1)}`);
const linkDay = (iso) => new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
const peopleCount = (n) => `${n} ${n === 1 ? 'person' : 'people'}`;

/** A whole number of people, null for no limit, or undefined when the text is neither. */
const readPeople = (input) => {
  const text = input.value.trim();
  if (!text) return input.validity?.badInput ? undefined : null;
  const n = Number(text);
  return Number.isInteger(n) && n >= 1 && n <= 10_000 ? n : undefined;
};
const PEOPLE_ERROR = 'Enter a whole number from 1 to 10,000, or leave this empty for no limit.';
const peopleInput = (value = '') => el('input', { type: 'number', min: '1', max: '10000', step: '1', inputmode: 'numeric', placeholder: 'No limit', value });

/** The card, or null on a server without invite links and when there is
 *  nothing to show. */
export async function inviteLinksCard() {
  let data;
  try { data = await api('/api/v1/invite-links'); } catch { return null; }
  if (!Array.isArray(data?.links) || (!data.available && !data.links.length)) return null;
  const list = el('div', { class: 'invite-links' });

  async function refresh() {
    try { data = await api('/api/v1/invite-links'); render(); } catch { /* keep the list on a passing error */ }
  }

  // ── one link ──
  function row(link) {
    const id = encodeURIComponent(link.id);
    const err = errSpan();
    const name = link.name || (link.opens ? `${link.opens.name} link` : 'Workspace link');
    const facts = [
      link.maxPeople ? `${link.joined} of ${link.maxPeople} joined` : `${peopleCount(link.joined)} joined`,
      link.status === 'off' ? 'Turned off' : `${link.status === 'ended' ? 'Ended' : 'Ends'} ${linkDay(link.expiresAt)}`,
      ...(link.opens && link.name ? [`Opens ${link.opens.name}`] : []),
      ...(link.opens?.guests ? ['Guests welcome'] : []),
      ...(link.groups.length ? [`Adds to ${link.groups.map(groupLabel).join(', ')}`] : []),
      ...(link.createdBy?.name ? [`Made by ${link.createdBy.name}`] : []),
    ];
    const note = link.status === 'full' ? 'Full. Raise the maximum to let more people in.' : link.status === 'paused' ? LINK_PAUSED[link.pause] : '';
    const editHost = el('div');
    const copyHost = el('div');
    const change = link.status === 'off' ? null : el('button', { type: 'button', 'aria-expanded': 'false', onclick: () => {
      const showing = editHost.childElementCount > 0;
      editHost.replaceChildren(...(showing ? [] : [editor(link, close)]));
      change.setAttribute('aria-expanded', String(!showing));
      if (!showing) editHost.querySelector('input')?.focus();
    } }, link.status === 'ended' ? 'Reopen' : 'Change');
    const close = () => { editHost.replaceChildren(); change.setAttribute('aria-expanded', 'false'); change.focus(); };
    const turnOff = link.status === 'off' || link.status === 'ended' ? null
      : armConfirmButton({ class: 'danger' }, 'Turn off', 'Turn off this link?', async (disarm) => {
          err.textContent = '';
          try { await api(`/api/v1/invite-links/${id}`, { method: 'DELETE' }); toast('Link turned off. People who joined keep their accounts.'); await refresh(); }
          catch (e) { err.textContent = e.message; disarm(); }
        });
    return el('div', { class: 'invite-link', role: 'group', 'aria-label': name, 'data-link': link.id },
      el('div', { class: 'invite-link-main' },
        el('div', { class: 'invite-link-name' }, name),
        el('div', { class: 'invite-link-facts' }, facts.join(' · ')),
        note ? el('div', { class: `status ${link.status === 'full' ? 'expired' : 'revoked'}` }, note) : null),
      el('div', { class: 'invite-link-actions' }, link.status === 'live' && link.url ? copyMessageButton(() => link.url, copyHost, 'Link copied', 'Copy link') : null, change, turnOff),
      copyHost, editHost, err);
  }

  function editor(link, close) {
    const people = peopleInput(link.maxPeople ?? '');
    const fixedEnd = link.opens?.guests;
    const day = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
    const ends = el('input', { type: 'date', min: day(Date.now()), max: day(Date.now() + 365 * 86_400_000), value: link.status === 'ended' ? day(Date.now() + 7 * 86_400_000) : day(Date.parse(link.expiresAt)) });
    const was = ends.value;
    const err = errSpan();
    const save = el('button', { class: 'primary', type: 'submit' }, 'Save');
    return el('form', { class: 'invite-link-edit', onsubmit: async (e) => {
      e.preventDefault();
      const maxPeople = readPeople(people);
      if (maxPeople === undefined) { err.textContent = PEOPLE_ERROR; people.focus(); return; }
      if (!fixedEnd && !ends.value) { err.textContent = 'Choose the day the link ends.'; ends.focus(); return; }
      err.textContent = '';
      save.disabled = true;
      // The day someone picks is the last day the link works, where they are.
      const last = new Date(`${ends.value}T23:59:59`);
      const moved = !fixedEnd && (ends.value !== was || link.status === 'ended');
      try {
        await api(`/api/v1/invite-links/${encodeURIComponent(link.id)}`, { method: 'PATCH', body: { maxPeople, ...(moved ? { expiresAt: last.toISOString() } : {}) } });
        toast('Link changed. The address stays the same.');
        await refresh();
      } catch (e2) { err.textContent = e2.message; save.disabled = false; }
    } },
      el('div', { class: 'invite-link-fields' },
        field('Maximum accounts', people),
        fixedEnd ? null : field('Last day', ends),
        el('div', { class: 'invite-link-buttons' }, save, el('button', { type: 'button', onclick: close }, 'Cancel'))),
      err);
  }

  function render() {
    const open = data.links.filter((l) => l.status !== 'off' && l.status !== 'ended');
    const past = data.links.filter((l) => l.status === 'off' || l.status === 'ended');
    list.replaceChildren(...open.map(row), ...(past.length
      ? [el('details', { class: 'compose-section invite-links-past' }, el('summary', {}, `Ended or turned off (${past.length})`), ...past.map(row))] : []));
  }

  // ── a new link ──
  const lasts = el('select', {}, ...LINK_LASTS.map((c) => el('option', { value: c.value, ...(c.value === '7' ? { selected: 'selected' } : {}) }, c.label)));
  const people = peopleInput();
  const nameIn = el('input', { type: 'text', maxlength: '80', autocomplete: 'off', placeholder: 'For example, Design team' });
  const boxes = (data.groups ?? []).map((g) => el('input', { type: 'checkbox', value: g }));
  const err = errSpan();
  const make = el('button', { class: 'primary', type: 'submit' }, 'Create link');
  const form = el('form', { class: 'invite-link-new', onsubmit: async (e) => {
    e.preventDefault();
    const maxPeople = readPeople(people);
    if (maxPeople === undefined) { err.textContent = PEOPLE_ERROR; people.focus(); return; }
    err.textContent = '';
    make.disabled = true;
    try {
      const { link } = await api('/api/v1/invite-links', { method: 'POST', body: {
        maxPeople, expiresAt: new Date(Date.now() + Number(lasts.value) * 86_400_000).toISOString(),
        groups: boxes.filter((b) => b.checked).map((b) => b.value), ...(nameIn.value.trim() ? { name: nameIn.value.trim() } : {}),
      } });
      const copied = await copyToClipboard(link.url);
      nameIn.value = ''; people.value = ''; for (const b of boxes) b.checked = false;
      await refresh();
      toast(copied ? 'Link created and copied' : 'Link created');
      const copy = list.querySelector(`[data-link="${link.id}"] button`);
      copy?.focus();
      // Without a clipboard the button shows the address in a box to copy from.
      if (!copied) copy?.click();
    } catch (e2) { err.textContent = e2.message; }
    make.disabled = false;
  } },
    el('div', { class: 'invite-link-fields' },
      field('Expires in', lasts), field('Maximum accounts', people), el('div', { class: 'invite-link-buttons' }, make)),
    el('details', { class: 'compose-section' }, el('summary', {}, boxes.length ? 'Name and groups' : 'Name'),
      el('div', { class: 'stack' }, field('Name', nameIn, {}, 'Only people who manage invitations see the name.'),
        boxes.length ? el('div', { role: 'group', 'aria-label': 'Groups' },
          el('div', { class: 'gr-label' }, 'Everyone who joins is added to'),
          el('div', { class: 'chk-list invite-link-groups' }, ...boxes.map((b) => el('label', { class: 'chk' }, b, el('span', {}, groupLabel(b.value)))))) : null)),
    err);

  render();
  const ways = linkOr(data.signIns ?? []);
  return el('div', { class: 'card invite-links-card' },
    headingWithTip('h2', 'Invite link', [
      `Each person creates an account with ${ways || 'your sign-in'}. A link cannot start email and password sign-in, so invite those people by email.`,
      'Changing the end date or the maximum keeps the same address. Turning a link off keeps the accounts of people who joined.',
    ]),
    el('p', { class: 'sub flush' }, 'Send one link to a whole team, for example in a group chat. Each person who opens the link creates their own account.'),
    data.available ? form : null, list);
}
