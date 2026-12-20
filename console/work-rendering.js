// SPDX-License-Identifier: MPL-2.0
const path = '/api/v1/work-renders';

export function latestStatus(current, incoming) {
  return current?.id === incoming.id && current.sequence > incoming.sequence ? current : incoming;
}

// Keep the same key across an ambiguous acknowledgement. Never submit
// automatically on reconnection, including after an ephemeral store restart.
export async function handoff(api, location, body) {
  if (location !== 'work') return null;
  try { return await api(path, { method: 'POST', body }); }
  catch (error) {
    if (error.status && error.status < 500) throw error;
    const found = await api(path + '?correlationId=' + encodeURIComponent(body.correlationId)).catch(() => null);
    if (found?.jobs?.length) return { ...found, job: found.jobs[0] };
    throw error;
  }
}

export async function renderWork(main, params, { api, el }) {
  const view = params.get('view') || 'maker';
  const query = new URLSearchParams({ view, offset: params.get('offset') || '0' });
  if (params.get('id')) query.set('id', params.get('id'));
  const data = await api(path + '?' + query);
  const notice = el('p', { role: 'status' });
  const list = el('div', { class: 'work-list' });
  const link = (title, suffix) => el('a', { href: '#/work-rendering' + suffix }, title);
  const button = (text, action) => el('button', { type: 'button', class: 'btn', onclick: async event => {
    const control = event.currentTarget;
    control.disabled = true;
    try { await action(); }
    catch (error) { notice.textContent = error.message || 'Connection lost. Refresh to check the job.'; }
    finally { control.disabled = false; }
  } }, text);
  const latest = new Map();
  let generation = 0;
  async function refresh() {
    const current = ++generation;
    try {
      const page = await api(path + '?' + query);
      if (current === generation) draw(page);
    } catch (error) {
      if (current === generation) { list.replaceChildren(); latest.clear(); notice.textContent = 'Status unavailable. Refresh to try again.'; }
    }
  }
  const mutation = async (url, method = 'POST', body = {}) => {
    try { await api(url, method === 'DELETE' ? { method } : { method, body }); }
    finally { await refresh(); }
  };
  function card(job) {
    const caps = job.capabilities || {};
    const target = '/api/v1/renders/' + job.id;
    const action = path + '?view=' + view + '&id=' + job.id + '&action=';
    const controls = el('div', { class: 'work-controls' },
      caps.cancel ? button('Cancel render', () => mutation(target, 'DELETE')) : null,
      caps.retry ? button('Retry failed item', () => mutation(action + 'retry')) : null,
      caps.download ? el('a', { href: job.result.href }, 'Download ' + job.format) : null,
      caps.revoke ? button('Revoke output', () => {
        if (confirm('End access to this output? Previously downloaded copies will remain.')) return mutation(action + 'revoke');
      }) : null);
    const destinationsPanel = el('div', { class: 'work-controls' });
    if (caps.deliver) controls.append(button('Choose destination', async () => {
      const { destinations } = await api('/api/v1/destinations');
      const choices = destinations.filter(d => d.formats.includes(job.format));
      if (!choices.length) notice.textContent = 'No permitted destination accepts this format.';
      destinationsPanel.replaceChildren();
      for (const d of choices) destinationsPanel.append(button('Send to ' + d.label, () => {
        if (confirm('Request delivery of ' + job.id + ' to ' + d.label + ' (' + d.visibility + ')? This may publish immediately.'))
          return mutation(target + '/deliveries', 'POST', { destinationId: d.id, name: job.id + '.' + job.format });
      }));
    }), destinationsPanel);
    if (caps.retryDelivery) controls.append(button('Retry delivery', () => {
      if (confirm('Retry sending to ' + job.destination + '?')) return mutation('/api/v1/deliveries/' + job.deliveryId + '/retry');
    }));
    return el('article', { class: 'card' },
      el('h3', {}, job.toolId ? job.toolId + ' · ' + job.format : job.id),
      el('p', {}, 'Remote · ' + job.rendering + ' · attempt ' + job.attempt + (job.maxAttempts ? ' of ' + job.maxAttempts : '')),
      el('p', {}, job.reason), el('p', {}, 'Review ' + job.review + ' · Distribution ' + job.distribution + ' · Receipt ' + job.receipt),
      job.result?.eligibleForExpiryAt ? el('p', {}, 'Eligible for expiry from ' + new Date(job.result.eligibleForExpiryAt).toLocaleString()) : null,
      job.destination ? el('p', {}, job.destination) : null,
      job.scheduled ? el('p', {}, 'Scheduled for ' + new Date(job.scheduled).toLocaleString()) : null,
      view !== 'support' ? el('details', {}, el('summary', {}, 'Job details · ' + job.ageSeconds + ' seconds since submission'),
        el('p', {}, job.id), job.inputRevision ? el('p', {}, 'Input ' + job.inputRevision + ' · Rendition ' + job.renditionRevision) : null) : null,
      controls);
  }
  function draw(page) {
    const visible = new Set(page.jobs.map(job => job.id));
    for (const id of latest.keys()) if (!visible.has(id)) latest.delete(id);
    const jobs = page.jobs.map(item => {
      const value = latestStatus(latest.get(item.id), item);
      latest.set(item.id, value);
      return value;
    });
    list.replaceChildren();
    if (view === 'operator') {
      for (const group of ['waiting','running','blocked','delayed','finished']) {
        const items = jobs.filter(j => j.group === group);
        list.append(el('h2', {}, group + ' (' + items.length + ')'), ...items.map(card));
      }
    } else list.append(...(jobs.length ? jobs.map(card) : [el('p', {}, 'No remote jobs on this page.')]));
    if (page.nextOffset !== null) list.append(link('Older jobs', '?view=' + view + '&offset=' + page.nextOffset));
  }
  const panel = el('section', { class: 'work-rendering' }, el('h1', {}, 'Work renders'),
    el('div', { class: 'work-controls' }, link('My tray', ''), data.operator ? link('Operator queue', '?view=operator') : null, button('Refresh', refresh)),
    el('p', {}, data.instance + ' · ' + (data.durability === 'durable' ? 'Jobs survive server restart.' : 'Temporary jobs can disappear on restart.')),
    notice);
  if (data.support) {
    const lookup = el('input', { placeholder: 'Job ID', 'aria-label': 'Job ID' });
    panel.append(el('div', { class: 'work-controls' }, lookup, button('Support lookup', () => {
      if (lookup.value.trim()) location.hash = '/work-rendering?view=support&id=' + encodeURIComponent(lookup.value.trim());
    })));
  }
  if (data.concurrency) panel.append(el('p', {}, data.concurrency + ' worker slots per process. Counts cover this page. Queue order is advisory.'));
  if (data.delegation) {
    const tool = el('input', { 'aria-label': 'Tool ID', placeholder: 'Tool ID' });
    const format = el('input', { 'aria-label': 'Format', value: 'svg' });
    const inputs = el('textarea', { 'aria-label': 'Tool inputs as JSON' }, '{}');
    let previous, correlationId;
    panel.append(el('details', { class: 'card' }, el('summary', {}, 'Render a tool'), tool, format, inputs,
      el('p', {}, 'Work receives the tool ID, format and all entered inputs. Private download only. ' +
        (data.retentionDays ? 'Output retention is ' + data.retentionDays + ' days unless held for delivery.' : 'No scheduled output expiry.')),
      el('div', { class: 'work-controls' },
        button('Render here', () => { notice.textContent = 'Continue in your local Lolly editor. Nothing was sent.'; }),
        button('Use Lolly Work', async () => {
          const request = { toolId: tool.value.trim(), format: format.value.trim(), inputs: JSON.parse(inputs.value) };
          if (!confirm('Send all entered inputs to ' + data.instance + ' for a private ' + request.format + ' render of ' + request.toolId + '?')) return;
          if (previous !== JSON.stringify(request)) correlationId = crypto.randomUUID();
          previous = JSON.stringify(request);
          notice.textContent = 'Uploading…';
          const saved = await handoff(api, 'work', { correlationId, request });
          previous = null;
          notice.textContent = saved.job.id + (saved.durability === 'durable' ? ' accepted. You can close this tab.' : ' accepted temporarily. A restart can lose this job.');
          await refresh();
        }))));
  }
  panel.append(list);
  main.replaceChildren(panel);
  draw(data);
  if (!panel.isConnected) return;
  const online = () => { if (panel.isConnected) void refresh(); else window.removeEventListener('online', online); };
  window.addEventListener('online', online);
  const timer = setInterval(() => {
    if (!document.hidden && !list.contains(document.activeElement) && !list.querySelector('details[open]') &&
        [...latest.values()].some(job => ['queued','running'].includes(job.rendering) || ['awaiting-approval','queued','delivering'].includes(job.distribution)))
      void refresh();
  }, 5000);
  const cleanup = new MutationObserver(() => {
    if (!panel.isConnected) { clearInterval(timer); window.removeEventListener('online', online); cleanup.disconnect(); }
  });
  cleanup.observe(document.body, { childList: true, subtree: true });
}
