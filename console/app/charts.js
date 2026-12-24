/** Charts and the activity line above each view. */
import { api, el, fmt } from './page.js';
import { dataTable, hideTip, showTip } from './table.js';

// ── charts ──────────────────────────────────────────────────────────────────
export const SERIES = ['var(--series-1)', 'var(--series-2)', 'var(--series-3)'];

/** Two-series day line chart with crosshair + tooltip, end labels, clean y ticks. */
export function lineChart(days, series /* [{key,label}] */) {
  const W = 640, H = 200, L = 34, T = 10, B = 22;
  // The right gutter holds the end labels ("<series> <value>"), so measure it
  // from the longest one: a fixed 86 clipped "Guest sessions 0" at the card edge.
  const endLabel = (s) => `${s.label} ${fmt(days[days.length - 1][s.key])}`;
  const R = Math.min(210, Math.max(86, 16 + 6 * Math.max(...series.map((s) => endLabel(s).length))));
  const max = Math.max(1, ...days.flatMap((d) => series.map((s) => d[s.key])));
  const step = max <= 5 ? 1 : max <= 20 ? 5 : max <= 100 ? 25 : 10 ** Math.floor(Math.log10(max)) / 2;
  const top = Math.ceil(max / step) * step;
  const x = (i) => L + (i / Math.max(1, days.length - 1)) * (W - L - R);
  const y = (v) => T + (1 - v / top) * (H - T - B);

  const svg = el('svg:svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': series.map((s) => s.label).join(' and ') + ' per day' });
  for (let v = 0; v <= top; v += step) {
    svg.append(el('line:svg', { x1: L, x2: W - R, y1: y(v), y2: y(v), stroke: v === 0 ? 'var(--baseline)' : 'var(--grid)', 'stroke-width': 1 }));
    svg.append(el('text:svg', { x: L - 6, y: y(v) + 3.5, 'text-anchor': 'end', 'font-size': 10, fill: 'var(--muted)' }, fmt(v)));
  }
  days.forEach((d, i) => {
    if (i % Math.ceil(days.length / 7) === 0 || i === days.length - 1) {
      svg.append(el('text:svg', { x: x(i), y: H - 6, 'text-anchor': 'middle', 'font-size': 10, fill: 'var(--muted)' }, d.date.slice(5)));
    }
  });
  // End labels sit at each series' final y — but series that end near the same
  // value (every series 0 in a quiet window) would print on top of each other.
  // Nudge collisions apart top-down at a 12px minimum, then shift the stack up
  // if the bottom label would leave the plot.
  const last = days[days.length - 1];
  const ends = series.map((s, si) => ({ si, y: y(last[s.key]), ly: 0 }));
  ends.sort((a, b) => a.y - b.y);
  let prevLy = -Infinity;
  for (const e of ends) { e.ly = Math.max(e.y, prevLy + 12); prevLy = e.ly; }
  const overflow = Math.max(0, (ends[ends.length - 1]?.ly ?? 0) - (H - B - 4));
  const labelY = new Map(ends.map((e) => [e.si, e.ly - overflow]));
  series.forEach((s, si) => {
    const path = days.map((d, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(d[s.key]).toFixed(1)}`).join('');
    svg.append(el('path:svg', { d: path, fill: 'none', stroke: SERIES[si], 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }));
    // end marker: ≥8px with a 2px surface ring
    svg.append(el('circle:svg', { cx: x(days.length - 1), cy: y(last[s.key]), r: 4, fill: SERIES[si], stroke: 'var(--surface)', 'stroke-width': 2 }));
    svg.append(el('text:svg', { x: W - R + 10, y: labelY.get(si) + 3.5, 'font-size': 11, fill: 'var(--ink-2)' },
      `${s.label} ${fmt(last[s.key])}`));
  });
  // crosshair + tooltip layer
  const cross = el('line:svg', { y1: T, y2: H - B, stroke: 'var(--baseline)', 'stroke-width': 1, visibility: 'hidden' });
  svg.append(cross);
  const hit = el('rect:svg', { x: L, y: T, width: W - L - R, height: H - T - B, fill: 'transparent' });
  hit.addEventListener('mousemove', (evt) => {
    const rect = svg.getBoundingClientRect();
    const px = ((evt.clientX - rect.left) / rect.width) * W;
    const i = Math.max(0, Math.min(days.length - 1, Math.round(((px - L) / (W - L - R)) * (days.length - 1))));
    cross.setAttribute('x1', x(i)); cross.setAttribute('x2', x(i));
    cross.setAttribute('visibility', 'visible');
    const rows = series.map((s, si) =>
      `<div class="t-row"><span class="swatch" style="background:${SERIES[si]}"></span>${s.label}: <b>${fmt(days[i][s.key])}</b></div>`).join('');
    showTip(evt, `<div class="t-title">${days[i].date}</div>${rows}`);
  });
  hit.addEventListener('mouseleave', () => { cross.setAttribute('visibility', 'hidden'); hideTip(); });
  svg.append(hit);

  const legend = el('div', { class: 'legend' },
    ...series.map((s, si) => el('span', { class: 'key' }, el('span', { class: 'swatch', style: `background:${SERIES[si]}` }), s.label)));
  const table = el('details', { class: 'tbl' }, el('summary', {}, 'View as table'),
    dataTable(['Date', ...series.map((s) => ({ label: s.label, num: true }))],
      days.map((d) => el('tr', {}, el('td', {}, d.date), ...series.map((s) => el('td', { class: 'num' }, d[s.key]))))));
  return el('div', { class: 'chart' }, legend, svg, table);
}

/** Horizontal bars: 14px thick, 4px rounded data-end, value at the tip, hover tooltip. */
export function hbarChart(rows, { color = SERIES[0], colorOf = null, unit = '', empty = 'Nothing here yet.' } = {}) {
  if (!rows.length) return el('p', { class: 'empty' }, empty);
  const max = Math.max(...rows.map((r) => r.value), 1);
  const chart = el('div', { class: 'hbar' },
    ...rows.flatMap((r) => {
      const c = colorOf ? colorOf(r) : color;
      const bar = el('div', {
        class: 'bar',
        style: `width:${Math.max(1.2, (r.value / max) * 100)}%;background:${c}`,
        onmousemove: (evt) => showTip(evt, `<div class="t-row"><span class="swatch" style="background:${c}"></span>${r.label}: <b>${fmt(r.value)}${unit}</b></div>`),
        onmouseleave: hideTip,
      });
      return [
        el('div', { class: 'lbl', title: r.label }, r.label),
        el('div', { class: 'track' }, bar, el('span', { class: 'val' }, fmt(r.value))),
      ];
    }));
  const table = el('details', { class: 'tbl' }, el('summary', {}, 'View as table'),
    dataTable(['Item', { label: 'Count', num: true }],
      rows.map((r) => el('tr', {}, el('td', {}, r.label), el('td', { class: 'num' }, r.value)))));
  return el('div', { class: 'chart' }, chart, table);
}

export function tile(label, value) {
  return el('div', { class: 'card tile' },
    el('div', { class: 'label' }, label),
    el('div', { class: 'value' }, value));
}

// ── per-view activity header ─────────────────────────────────────────────────
// Every topic view opens with the same shape: a 30-day line of ITS slice of
// the audit stream + three computed insight tiles (total, delta vs the prior
// 30 days, busiest day). One fetch (60 days, counts only) serves every view —
// memoized below — and a viewer without telemetry.view simply sees no header
// (fetch-tolerant, like stats on the Overview). Series hues follow SERIES in
// fixed order; deltas stay in ink (an activity swing is not a status).
let seriesMemo = { at: 0, p: null };
function fetchSeries() {
  if (!seriesMemo.p || Date.now() - seriesMemo.at > 30_000) {
    seriesMemo = { at: Date.now(), p: api('/api/v1/stats/series?days=60').catch(() => null) };
  }
  return seriesMemo.p;
}

// A matcher is an exact action name, a 'prefix.' (trailing dot ⇒ startsWith),
// or '*' (every action) — mirrors how audit actions namespace themselves.
function countMatching(counts, matchers) {
  let n = 0;
  for (const [action, c] of Object.entries(counts)) {
    if (matchers.some((m) => m === '*' || (m.endsWith('.') ? action.startsWith(m) : action === m))) n += c;
  }
  return n;
}

export async function activityHeader(caption, seriesDef /* [{key,label,match:[…]}] */, extraTiles = []) {
  const data = await fetchSeries();
  if (!data?.days?.length) return null;
  const rows = data.days.map((d) => {
    const r = { date: d.date };
    for (const s of seriesDef) r[s.key] = countMatching(d.counts, s.match);
    return r;
  });
  const win = rows.slice(-30);
  const prior = rows.slice(0, -30);
  const dayTotal = (r) => seriesDef.reduce((a, s) => a + r[s.key], 0);
  const total = win.reduce((a, r) => a + dayTotal(r), 0);
  const prev = prior.reduce((a, r) => a + dayTotal(r), 0);
  const busiest = win.reduce((b, r) => (dayTotal(r) > dayTotal(b) ? r : b), win[0]);
  const delta = prev ? Math.round(((total - prev) / prev) * 100) : null;
  return el('details', { class: 'card activity-summary' },
    el('summary', {}, 'Activity · last 30 days', el('span', { class: 'muted' }, `${fmt(total)} events`)),
    el('p', { class: 'sub flush' }, caption),
    el('div', { class: 'grid tiles' },
      tile('Last 30 days', fmt(total)),
      tile('vs prior 30 days', delta === null ? (total ? 'new activity' : '—') : delta === 0 ? 'level' : `${delta > 0 ? '↑' : '↓'} ${Math.abs(delta)}%`),
      tile('Busiest day', total ? `${busiest.date.slice(5)} · ${fmt(dayTotal(busiest))}` : '—'),
      ...extraTiles),
    lineChart(win, seriesDef.map(({ key, label }) => ({ key, label }))));
}
