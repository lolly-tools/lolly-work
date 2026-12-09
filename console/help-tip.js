// SPDX-License-Identifier: MPL-2.0
/**
 * Compact (i) info-tip primitive matching the Lolly shell's help-tip behavior.
 * Keeps the popover mounted with [hidden] so screen readers (aria-describedby)
 * and DOM text inspections can read the help copy without cluttering the page.
 */

const SVG_NS = 'http://www.w3.org/2000/svg';
let _helpTipSeq = 0;

function makeSvg(doc, size, strokeWidth, shapes) {
  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', String(strokeWidth));
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  for (const [tag, attrs] of shapes) {
    const node = doc.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    svg.append(node);
  }
  return svg;
}

function closeHelpTipPop(pop, restoreFocus = false) {
  pop.hidden = true;
  const btn = pop.closest('.help-tip-host')?.querySelector('.help-tip-btn');
  if (btn) {
    btn.setAttribute('aria-expanded', 'false');
    if (restoreFocus) btn.focus();
  }
}

function closeAllHelpTips(doc, exceptPop = null) {
  for (const open of doc.querySelectorAll('.help-tip-pop:not([hidden])')) {
    if (open === exceptPop) continue;
    closeHelpTipPop(open, false);
  }
}

export function wireHelpTips(doc) {
  if (!doc || doc._helpTipsWired) return;
  doc._helpTipsWired = true;
  doc.addEventListener('click', (event) => {
    const target = event.target;
    if (!target || typeof target.closest !== 'function') return;
    if (!target.closest('.help-tip-btn, .help-tip-pop')) {
      closeAllHelpTips(doc, null);
    }
  });
  doc.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    const open = doc.querySelector('.help-tip-pop:not([hidden])');
    if (!open) return;
    event.preventDefault();
    event.stopPropagation();
    closeHelpTipPop(open, true);
  }, true);
}

export function createHelpTipParts(doc, text, label = '') {
  wireHelpTips(doc);
  const id = `helptip-${++_helpTipSeq}`;
  const cleanLabel = String(label || '').replace(/\s+/g, ' ').trim();
  const ariaLabel = cleanLabel ? `About ${cleanLabel}` : 'More info';

  const btn = doc.createElement('button');
  btn.type = 'button';
  btn.className = 'help-tip-btn';
  btn.setAttribute('aria-expanded', 'false');
  btn.setAttribute('aria-controls', id);
  btn.setAttribute('aria-label', ariaLabel);
  btn.append(makeSvg(doc, 13, 2, [
    ['circle', { cx: 12, cy: 12, r: 10 }],
    ['path', { d: 'M12 16v-4' }],
    ['path', { d: 'M12 8h.01' }],
  ]));

  const pop = doc.createElement('div');
  pop.className = 'help-tip-pop';
  pop.id = id;
  pop.setAttribute('role', 'region');
  pop.setAttribute('aria-label', ariaLabel);
  pop.hidden = true;

  const entries = Array.isArray(text) ? text : [text];
  for (const item of entries) {
    if (item === null || item === undefined || item === false || item === '') continue;
    const p = doc.createElement('p');
    p.className = 'help-tip-body';
    if (Array.isArray(item)) {
      for (const part of item) {
        if (part === null || part === undefined || part === false) continue;
        p.append(part.nodeType ? part : doc.createTextNode(String(part)));
      }
    } else {
      p.append(item.nodeType ? item : doc.createTextNode(String(item)));
    }
    pop.append(p);
  }

  const closeBtn = doc.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'help-tip-close';
  closeBtn.setAttribute('aria-label', 'Close');
  closeBtn.append(makeSvg(doc, 11, 2.2, [
    ['path', { d: 'M18 6 6 18' }],
    ['path', { d: 'm6 6 12 12' }],
  ]));
  pop.append(closeBtn);

  btn.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    const willOpen = pop.hidden;
    closeAllHelpTips(doc, pop);
    pop.hidden = !willOpen;
    btn.setAttribute('aria-expanded', String(willOpen));
  });

  closeBtn.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    closeHelpTipPop(pop, true);
  });

  return { id, btn, pop };
}

export function helpTip(doc, text, label = '') {
  const { btn, pop } = createHelpTipParts(doc, text, label);
  const host = doc.createElement('span');
  host.className = 'help-tip-host help-tip-inline';
  host.append(btn, pop);
  return host;
}

export function headingWithTip(doc, tag, title, tipText, attrs = {}) {
  const heading = doc.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined) continue;
    heading.setAttribute(k, String(v));
  }
  heading.classList.add('flush');
  const parts = Array.isArray(title) ? title : [title];
  for (const part of parts) {
    if (part === null || part === undefined || part === false) continue;
    heading.append(part.nodeType ? part : doc.createTextNode(String(part)));
  }
  if (!tipText) return heading;
  const labelText = attrs['aria-label'] || heading.textContent || '';
  const { btn, pop } = createHelpTipParts(doc, tipText, labelText);
  const wrap = doc.createElement('div');
  wrap.className = 'heading-with-tip help-tip-host';
  wrap.append(heading, btn, pop);
  return wrap;
}

export function labelWithTip(doc, labelText, tipText, forId = '') {
  const label = doc.createElement(forId ? 'label' : 'span');
  label.className = forId ? 'field-label' : 'field-title';
  if (forId) label.setAttribute('for', forId);
  label.append(doc.createTextNode(String(labelText)));
  if (!tipText) return label;
  const { id, btn, pop } = createHelpTipParts(doc, tipText, labelText);
  const row = doc.createElement('div');
  row.className = 'field-label-row help-tip-host';
  row.dataset.tipId = id;
  row.append(label, btn, pop);
  return row;
}
