// SPDX-License-Identifier: MPL-2.0
const endpoint = '/api/v1/audit/team';
const questions = { members: 'Actions by members', resources: 'Changes to team resources' };
const timeline = params => '#/audit?' + params;

export function incidentReturn(params) {
  const path = params?.get('returnTo');
  return path && /^#\/audit\?snapshot=[\w-]+(?:&(?:cursor|pin)=[\w-]+)*$/.test(path) ? path : '';
}

function explain(error) {
  if (error.status === 401 || error.status === 403) return 'Access denied. Sign in with audit permission.';
  if (error.status === 410) return 'This link or snapshot has expired. Start a new search.';
  if (error.status === 400) return 'Invalid filters or incident link. Check the period and team.';
  return 'The audit service could not load the evidence. Try again.';
}

function reportControls(el, api, query, host) {
  const status = el('div', { role: 'status' });
  const button = el('button', { type: 'button', class: 'btn' }, 'Create redacted report');
  function fail(error) {
    if (error.status === 401 || error.status === 403) host.replaceChildren(el('p', { role: 'alert' }, explain(error)));
    else status.replaceChildren(explain(error));
  }
  button.onclick = async () => {
    button.disabled = true;
    status.replaceChildren('Checking report access…');
    try {
      const report = await api(endpoint + '/report?' + query, { method: 'POST', body: {} });
      const download = el('a', { href: report.href }, 'Download JSON');
      download.onclick = async event => {
        event.preventDefault();
        status.replaceChildren('Generating report…');
        try {
          const res = await fetch(report.href);
          if (!res.ok) throw res;
          const reader = res.body.getReader();
          const chunks = [];
          let bytes = 0;
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value);
            bytes += value.byteLength;
            status.textContent = 'Received ' + bytes.toLocaleString() + ' bytes';
          }
          if (!status.isConnected) return;
          const url = URL.createObjectURL(new Blob(chunks, { type: 'application/json' }));
          el('a', { href: url, download: report.reference + '.json' }).click();
          setTimeout(() => URL.revokeObjectURL(url), 30000);
          status.textContent = 'Download requested for ' + report.reference;
        } catch (error) { fail(error); }
      };
      status.replaceChildren(download, ' · ' + report.reference + ' · Expires ' + report.expiresAt);
    } catch (error) { fail(error); }
    finally { button.disabled = false; }
  };
  return el('div', { class: 'team-actions' }, button, status);
}

export async function renderTeamAudit(main, params, { el, api, canAction }) {
  const { location, history } = main.ownerDocument.defaultView;
  const host = el('section', { class: 'team-audit stack' });
  main.append(el('h1', {}, 'Audit a team'), el('a', { href: '#/home?task=audit-team' }, 'Choose another team'), host);
  const team = params.getAll('team');
  const query = new URLSearchParams(params);
  let data;
  if (params.has('snapshot') || params.has('since')) {
    try {
      data = await api(endpoint + '?' + query);
      if (!data?.coverage) throw new Error();
    } catch (error) {
      host.append(el('p', { role: 'alert' }, explain(error)), el('a', { href: '#/audit' }, 'Open audit log'));
      return;
    }
  }
  const now = Date.now();
  const filters = data?.filters ?? { teams: team, mode: 'members', since: new Date(now - 7 * 86400000).toISOString(), until: new Date(now).toISOString() };
  const timezone = filters.timezone ?? 'UTC';
  const mode = el('select', {}, ...Object.entries(questions).map(([value, label]) => el('option', { value }, label)));
  mode.value = filters.mode;
  const date = value => el('input', { type: 'datetime-local', step: '0.001', required: '', value: value.slice(0, -1) });
  const start = date(filters.since), end = date(filters.until);
  const current = el('input', { type: 'checkbox' });
  current.checked = !!filters.includeCurrent;
  const fallback = el('label', {}, current, ' Include current members during unknown periods. Their past membership is unconfirmed.');
  const sync = () => { fallback.hidden = mode.value !== 'members' || (!canAction('grant.edit') && filters.teams.some(t => t.startsWith('group:'))); };
  mode.onchange = sync;
  sync();
  const form = el('form', { class: 'card stack' },
    el('h2', {}, filters.teams.join(' · ')),
    el('label', {}, 'Question', mode),
    el('p', { class: 'sub' }, 'Actions by members follows people, even when they edit another team’s work. Changes to team resources follows the work, even when someone outside the team edits it.'),
    el('div', { class: 'team-actions' }, el('label', {}, 'Start UTC (included)', start), el('label', {}, 'End UTC (excluded)', end)),
    fallback, el('div', {}, el('button', { class: 'primary', type: 'submit' }, 'Search timeline')));
  form.onsubmit = event => {
    event.preventDefault();
    const search = new URLSearchParams({ mode: mode.value, since: start.value + 'Z', until: end.value + 'Z', timezone });
    for (const t of filters.teams) search.append('team', t);
    if (!fallback.hidden && current.checked) search.set('current', '1');
    location.hash = timeline(search);
  };
  host.append(form);
  if (!data) return;

  const { coverage, snapshot, events, pinned, next } = data;
  const localTime = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone, dateStyle: 'medium', timeStyle: 'long',
  });
  const displayTime = value => timezone === 'UTC' ? value : localTime.format(new Date(value));
  const view = new URLSearchParams({ snapshot });
  if (params.has('cursor')) view.set('cursor', params.get('cursor'));
  for (const event of pinned) view.append('pin', event.id);
  const reportQuery = new URLSearchParams(view);
  reportQuery.delete('cursor');
  const incident = timeline(view);
  if (host.isConnected) history.replaceState(null, '', incident);
  const pinHref = id => {
    const copy = new URLSearchParams(view);
    if (copy.has('pin', id)) copy.delete('pin', id);
    else copy.append('pin', id);
    return timeline(copy);
  };
  const gaps = coverage.gaps.map(g => el('li', {}, (g.team ? g.team + ' · ' : '') + g.reason + ' · ' + g.since + ' to ' + g.until));
  const checks = pinned.map(e => el('li', {}, e.subject + ' · ' + e.id + ' · Check outcome and authority. ',
    el('a', { href: pinHref(e.id) }, 'Remove pin')));
  host.append(el('section', { class: 'card stack' },
    el('h2', {}, 'Incident · ' + questions[filters.mode]),
    el('p', {}, displayTime(filters.since) + ' to ' + displayTime(filters.until) + ' · ' + timezone + ' · ' + coverage.boundaries),
    el('p', {}, 'Snapshot ' + coverage.asOf + ' · ' + coverage.scope),
    el('p', {}, coverage.limits),
    el('p', {}, coverage.observed + ' observed' + (filters.includeCurrent ? ' · ' + coverage.currentOnly + ' current-membership matches only' : '')),
    coverage.retainedFrom ? el('p', {}, 'Retention starts ' + coverage.retainedFrom) : null,
    gaps.length || checks.length ? el('h3', {}, 'Unresolved checks and gaps') : null,
    gaps.length || checks.length ? el('ul', {}, ...gaps, ...checks) : null,
    el('a', { href: incident }, 'Incident link for authorised colleagues'),
    data.exportsEnabled ? reportControls(el, api, reportQuery, host) : null));
  if (data.state === 'expired') host.append(el('p', { role: 'status' }, 'Records for this period are beyond retention.'));
  else if (!events.length) host.append(el('p', { role: 'status' }, 'No matches in the available evidence.'));
  for (const e of events) {
    const account = e.authority || e.actor;
    const programme = filters.teams.length === 1 && filters.teams[0].startsWith('group:programme-') ? filters.teams[0].slice(16) : '';
    const target = /^(programme|company|user):/.test(e.subject) ? e.subject : account;
    const identity = programme && target.startsWith('user:') ? 'person:' + programme + ':' + target.slice(5) : target;
    const contain = canAction('programme.manage') && /^(programme|company|user):/.test(target)
      ? '#/home?' + new URLSearchParams({ task: 'block-partner', target: identity, returnTo: incident }) : '';
    const pinnedHere = view.has('pin', e.id);
    host.append(el('details', { class: 'card' },
      el('summary', {}, el('time', { datetime: e.at, title: e.at }, displayTime(e.at)), ' · ' + e.actor + ' · ' + e.action.replace(/[.-]/g, ' ') + ' · ' + e.subject,
        e.basis === 'current-only' ? ' · Current membership only. Past membership unknown.' : ''),
      el('p', {}, 'Actor ' + e.actor + (e.authority ? ' · Delegated by ' + e.authority : '') + ' · Outcome ' + e.outcome),
      el('p', {}, 'Evidence ' + e.id + ' · ' + e.action + ' · ' + e.subject),
      el('div', { class: 'team-actions' },
        pinnedHere || pinned.length < 20 ? el('a', { href: pinHref(e.id) }, pinnedHere ? 'Remove pin' : 'Pin for review') : null,
        contain ? el('a', { href: contain }, 'Review partner access for ' + target) : null)));
  }
  if (view.has('cursor')) {
    view.delete('cursor');
    host.append(el('a', { href: timeline(view) }, 'Newest events'));
  }
  if (next) {
    view.set('cursor', next);
    host.append(el('a', { href: timeline(view) }, 'Older events'));
  }
}
