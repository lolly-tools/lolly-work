// SPDX-License-Identifier: MPL-2.0
// Plan 85. The server describes the reviewed relationship and its current rights.
// The permanent choice mounts the existing Exit preview, never an apply request.
const base = '/api/v1/partner-containment';
const scopeName = s => [s.programmeId, s.companyId && 'company ' + s.companyId, s.userId && 'person ' + s.userId].filter(Boolean).join(' / ');

export function mountPartnerContainment(host, scope, { el, api, exitCard }) {
  const button = (title, onclick) => el('button', { type: 'button', class: 'btn', onclick }, title);
  const note = text => el('p', { class: 'sub flush' }, text);
  const warning = text => el('p', { class: 'policy-warning flush', role: 'alert' }, text);
  const heading = title => el('h2', { tabindex: '-1', class: 'flush' }, title);
  const rows = (title, items) => el('details', {},
    el('summary', {}, title + ' · ' + (items ? items.length : 'Unknown')),
    items?.length ? el('ul', {}, items.map(text => el('li', {}, text))) : note(items ? 'No matches in this review.' : 'Coverage unavailable.'));
  const panel = el('section', { class: 'card stack partner-containment', 'aria-label': 'Partner access review' });
  host.append(panel);
  let generation = 0;
  const show = (...nodes) => {
    panel.replaceChildren(...nodes.filter(Boolean));
    panel.querySelector('h2')?.focus();
  };
  const preview = s => api(base + '/preview?' + new URLSearchParams(s));
  function receipt(r) {
    const open = r.action !== 'lift';
    show(heading(open ? 'Restriction recorded' : 'Restriction lifted'),
      note(r.instance + ' · ' + scopeName(r.scope)), note(r.incident + ' · ' + r.at + ' · ' + r.actor),
      note(r.reason + ' · Review owner ' + r.reviewOwner),
      warning('Coverage is incomplete. Check pending and failed paths before handing off.'),
      rows('Confirmed', r.confirmed), rows('Pending or unsupported', r.pending), rows('Failed', r.failed), rows('Unaffected', r.unaffected),
      el('div', { class: 'containment-actions' },
        open ? button('Verify now', () => review(r.scope, 'verify', r)) : null,
        open ? button('Retry incomplete', () => review(r.scope, 'retry', r)) : null,
        button('Review restriction', () => review(r.scope))));
  }
  function confirm(p, action, destination) {
    const key = globalThis.crypto.randomUUID();
    const reason = el('input', { required: '', maxlength: 500, value: p.active?.reason ?? '' });
    const owner = el('input', { required: '', maxlength: 128, value: p.active?.reviewOwner || p.team || '' });
    const name = scopeName(p.scope);
    const label = { hold: 'Stop access temporarily', lift: 'Lift restriction', retry: 'Retry incomplete', verify: 'Verify now' }[action];
    const submit = el('button', { type: 'submit', class: 'btn primary' }, label + ' · ' + name);
    const message = el('div', { role: 'status' });
    let body;
    const form = el('form', { class: 'stack', onsubmit: async event => {
      event.preventDefault();
      if (submit.disabled) return;
      submit.disabled = true;
      reason.readOnly = owner.readOnly = true;
      body ??= { key, scope: p.scope, action, version: p.version, proof: p.proof, expires: p.expires,
        reason: reason.value, reviewOwner: owner.value };
      message.textContent = 'Checking current authority and access…';
      try {
        const result = await api(base + '/commit', { method: 'POST', body });
        if (panel.contains(form)) receipt(result);
      } catch (e) {
        if (e.code === 'REAUTH_REQUIRED') show(warning(e.message),
          el('a', { class: 'btn', href: '/api/auth/login?prompt=login&returnTo=' + encodeURIComponent('/admin#/home?task=block-partner') }, 'Sign in again'));
        else if (e.status === 403 || e.status === 401) show(warning('Permission changed. Sign in and check access again.'));
        else if (e.status && e.status < 500) show(warning(e.message), button('Review again', () => review(p.scope)));
        else {
          message.textContent = 'Result unknown. Retry this same request or check incident receipts.';
          submit.disabled = false;
        }
      }
    } },
    action === 'lift' ? warning('Check the current grants above. Lifting removes only this hold. Expired rights, old credentials and withdrawn consent stay withdrawn.') : null,
    action === 'hold' ? button('Emergency review', () => {
      reason.value ||= 'Emergency restriction pending incident review';
      owner.value ||= p.team || '';
      (owner.value ? submit : owner).focus();
    }) : null,
    el('label', {}, 'Reason', reason), el('label', {}, 'Review owner', owner), submit, message);
    destination.replaceChildren(form);
    reason.focus();
  }
  async function review(s, action, prior) {
    const turn = ++generation;
    panel.replaceChildren(el('p', { role: 'status' }, 'Reviewing partner access…'));
    try {
      const p = await preview(s);
      if (turn !== generation) return;
      if (!p?.version || !p.proof || !p.scope || !Array.isArray(p.unsupported)
        || p.scope.programmeId !== s.programmeId || p.scope.companyId !== s.companyId || p.scope.userId !== s.userId) throw new Error('Impact preview unavailable.');
      const controls = el('div', { class: 'stack' });
      const choice = el('div', { class: 'containment-actions' });
      if (p.mayHold) choice.append(button('Stop access temporarily', () => confirm(p, 'hold', controls)));
      else if (p.mayLift) choice.append(button('Review lifting this restriction', () => confirm(p, 'lift', controls)));
      else choice.append(note('Temporary controls unavailable. Ask an administrator with containment permission.'));
      if (!s.userId && p.programme && !p.active && exitCard) {
        choice.append(button('End the partnership', () => {
          controls.replaceChildren(exitCard({ id: s.programmeId, name: p.programme, team: p.team }, {
            company: s.companyId ? { id: s.companyId, name: p.company } : null, reload: () => review(s),
          }));
          controls.querySelector('select:not([disabled])')?.focus();
        }));
      } else choice.append(note('Permanent Exit requires a live company or programme without this restriction.'));
      show(heading((p.company || p.signIns.find(u => u.id === s.userId)?.email || p.programme || 'Former relationship') + ' · ' + scopeName(s)),
        note(p.instance + ' · ' + (p.programme || s.programmeId) + ' · Owning team ' + (p.team || 'unassigned')),
        p.active ? button('Open incident ' + p.active.incident, () => receipt(p.active)) : null,
        p.duplicateCompanies.length ? warning('Same company name also appears in ' + p.duplicateCompanies.map(c => c.programmeId + ' / ' + c.id).join(', ')) : null,
        note('A hold preserves ownership and assets. Scoped links and service tokens marked for revocation need replacing. Exit can transfer projects and retire assets after a separate review.'),
        warning('Coverage is incomplete. ' + p.unsupported.join(' ')),
        p.selectors.some(d => d.staffShareDomain) ? warning('Staff also use ' + p.selectors.filter(d => d.staffShareDomain).map(d => d.domain).join(', ') + '. Domain matches are for review only.') : null,
        rows('Current programme grants', p.policyGrants),
        p.overBound.length ? warning('Over the Exit row limit · ' + p.overBound.join(', ') + '. A hold still applies.') : null,
        rows('Sign-ins and matching identities', p.signIns.map(u => [u.email, u.id, ...u.identities.map(i => i.provider + ' ' + (i.email || '')), u.disabled ? 'disabled' : u.signInHeld ? 'sign-in stopped' : 'other access retained'].join(' · '))),
        rows('Live rooms to check', p.liveRooms?.map(r => r.id + ' · ' + r.seats + ' seats')),
        rows('Invitations', p.invitations.map(i => i.email + ' · ' + i.id)),
        rows('Service tokens', p.tokens.map(t => t.label + ' · ' + t.id + ' · revoke')),
        rows('Automatic enrolment', p.automaticEnrolment.map(d => d.domain + ' · ' + d.status)),
        rows('Shared links', p.sharedLinks.map(l => l.kind + ' · ' + l.id + (l.revoke ? ' · revoke' : ' · review separately'))),
        rows('Scheduled deliveries', p.scheduledDeliveries.map(d => d.id + ' · ' + d.state + (d.held ? ' · check before dispatch' : ' · review separately'))),
        rows('Projects · current policy / with hold', p.signIns.flatMap(u => u.access.map(a => u.email + ' · ' + a.projectId + ' · ' + a.normal + ' / ' + a.held))),
        rows('Unaffected access', p.unaffected),
        choice, controls);
      if (action && p.mayLift && prior.incident === p.active?.incident) {
        confirm(p, action, controls);
        if (action === 'verify') controls.querySelector('form').requestSubmit();
      }
    } catch (e) {
      if (turn === generation) show(warning(e.message || 'Review unavailable.'), button('Retry review', () => review(s)));
    }
  }
  if (scope) return review(scope);
  const history = button('Incident receipts', async () => {
    try {
      const { receipts } = await api(base);
      show(heading('Incident receipts'), receipts.length ? el('div', { class: 'stack' }, receipts.map(r =>
        button(scopeName(r.scope) + ' · ' + r.action + ' · ' + r.at, () => receipt(r)))) : note('No receipts found.'));
    } catch (e) { show(warning('Incident history unavailable.'), history); }
  });
  panel.append(note('A domain only filters matches. Staff may share it. Choose a specific partner relationship.'), history);
}
