// SPDX-License-Identifier: MPL-2.0
/**
 * Replace each `<use>` that points inside its own document with a copy of what it points
 * at, before the SVG cleaning, which removes every `<use>`. Without this a partner's logo
 * that draws a shape once and repeats it would lose each repeat.
 *
 * This is the Lolly shell's own pass (shells/web/src/bridge/svg-use-inline.ts), kept in
 * step by tests/company-logo-checks.test.ts. Two things differ here: the DOM is passed in,
 * and copies have a byte budget, because this markup is somebody else's and the server
 * must not grow a small file into a very large one.
 */

/** Copies made per document. A drawing with more repeats keeps the rest as `<use>`. */
export const USE_INLINE_MAX_COPIES = 4000;
/** Elements written by all copies together, the guard against a doubling chain. */
export const USE_INLINE_MAX_NODES = 20_000;
/** Characters written by all copies together. A `<use>` past it is left for the cleaning to remove. */
export const USE_INLINE_MAX_COPIED_CHARS = 2_000_000;
/** How deep a `<use>` inside a copied target is followed. */
export const USE_INLINE_MAX_DEPTH = 8;
/** Markup longer than this is passed through untouched. */
export const USE_INLINE_MAX_CHARS = 4_000_000;

const SVG_NS = 'http://www.w3.org/2000/svg';
const XLINK_NS = 'http://www.w3.org/1999/xlink';
/** A plain user-unit length: `12`, `-3.5`, `1e2`, `4px`. Percentages are not rewritten. */
const PLAIN_LENGTH = /^\s*(-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?)(?:px)?\s*$/i;

export interface UseInlineResult {
  /** The rewritten markup, or the input when nothing was rewritten. */
  markup: string;
  /** `<use>` elements replaced by a copy. */
  inlined: number;
  /** `<use>` elements left for the sanitiser to remove. */
  left: number;
}

/* The little of the DOM this pass uses; the server has no DOM types. */
interface Node { cloneNode(deep: boolean): Node }
interface Attr { name: string; value: string; namespaceURI: string | null }
interface Element extends Node {
  localName: string; attributes: ArrayLike<Attr>; childNodes: ArrayLike<Node>; isConnected: boolean; outerHTML: string;
  parentNode: { replaceChild(next: Node, old: Node): unknown } | null;
  getAttribute(name: string): string | null; getAttributeNS(ns: string, name: string): string | null;
  setAttribute(name: string, value: string): void; removeAttribute(name: string): void;
  getElementsByTagName(name: string): ArrayLike<Element>; contains(node: Node): boolean; appendChild(node: Node): unknown;
}
interface Document { documentElement: Element | null; getElementsByTagName(name: string): ArrayLike<Element>; createElementNS(ns: string, name: string): Element }
export interface DomTools {
  DOMParser: new () => { parseFromString(text: string, type: string): Document };
  XMLSerializer: new () => { serializeToString(node: unknown): string };
}

function plain(value: string | null): number | null {
  if (value === null || value === '') return 0;
  const m = PLAIN_LENGTH.exec(value);
  return m ? Number(m[1]) : null;
}

function localTarget(use: Element): string | null {
  const href = use.getAttribute('href') ?? use.getAttributeNS(XLINK_NS, 'href') ?? use.getAttribute('xlink:href');
  if (href?.[0] !== '#' || href.length < 2) return null;
  return href.slice(1);
}

/**
 * Inline same-document `<use>` references. Never throws: markup this pass cannot
 * read (not well-formed XML, over the size bound) comes back unchanged.
 */
export function inlineLocalUse(markup: string, tools: DomTools): UseInlineResult {
  const untouched: UseInlineResult = { markup, inlined: 0, left: 0 };
  if (markup.length > USE_INLINE_MAX_CHARS || !/<use[\s/>]/i.test(markup)) return untouched;
  let doc: Document;
  try {
    // An XML parse runs nothing: no script, no load, no fetch.
    doc = new tools.DOMParser().parseFromString(markup, 'image/svg+xml');
  } catch {
    return untouched;
  }
  const root = doc.documentElement;
  if (root?.localName !== 'svg' || doc.getElementsByTagName('parsererror').length) return untouched;

  const byId = new Map<string, Element>();
  for (const el of Array.from(doc.getElementsByTagName('*'))) {
    const id = el.getAttribute('id');
    if (id && !byId.has(id)) byId.set(id, el);
  }

  let inlined = 0;
  let nodes = 0;
  let chars = 0;
  let stopped = false;

  const expand = (use: Element, depth: number, chain: ReadonlySet<Element>): void => {
    if (stopped) return;
    const id = localTarget(use);
    const target = id === null ? undefined : byId.get(id);
    const x = plain(use.getAttribute('x'));
    const y = plain(use.getAttribute('y'));
    if (!target || x === null || y === null || chain.has(target) || target.contains(use) || depth > USE_INLINE_MAX_DEPTH) return;
    const size = target.getElementsByTagName('*').length + 2;
    const length = target.outerHTML.length;
    if (inlined >= USE_INLINE_MAX_COPIES || nodes + size > USE_INLINE_MAX_NODES || chars + length > USE_INLINE_MAX_COPIED_CHARS) {
      stopped = true;
      return;
    }

    const wrapper = doc.createElementNS(SVG_NS, 'g');
    for (const attr of Array.from(use.attributes)) {
      const name = attr.name;
      if (name === 'x' || name === 'y' || name === 'width' || name === 'height' || name === 'href' || name === 'xlink:href') continue;
      if (name === 'xmlns:xlink' || attr.namespaceURI === XLINK_NS) continue;
      wrapper.setAttribute(name, attr.value);
    }
    if (x !== 0 || y !== 0) {
      const own = (use.getAttribute('transform') ?? '').trim();
      wrapper.setAttribute('transform', `${own}${own ? ' ' : ''}translate(${x} ${y})`);
    }

    let copy: Element;
    if (target.localName === 'symbol') {
      copy = doc.createElementNS(SVG_NS, 'svg');
      for (const name of ['viewBox', 'preserveAspectRatio', 'class', 'style', 'fill', 'stroke', 'opacity']) {
        const v = target.getAttribute(name);
        if (v !== null) copy.setAttribute(name, v);
      }
      copy.setAttribute('width', use.getAttribute('width') ?? '100%');
      copy.setAttribute('height', use.getAttribute('height') ?? '100%');
      // A symbol clips to its viewport unless it says otherwise; so does a nested svg.
      for (const child of Array.from(target.childNodes)) copy.appendChild(child.cloneNode(true));
    } else {
      copy = target.cloneNode(true) as Element;
      if (target.localName === 'svg') {
        const w = use.getAttribute('width');
        const h = use.getAttribute('height');
        if (w !== null) copy.setAttribute('width', w);
        if (h !== null) copy.setAttribute('height', h);
      }
    }
    copy.removeAttribute('id');
    for (const el of Array.from(copy.getElementsByTagName('*'))) el.removeAttribute('id');

    wrapper.appendChild(copy);
    use.parentNode?.replaceChild(wrapper, use);
    inlined += 1;
    nodes += size;
    chars += length;

    const next = new Set(chain);
    next.add(target);
    for (const inner of Array.from(copy.getElementsByTagName('use'))) expand(inner, depth + 1, next);
  };

  for (const use of Array.from(doc.getElementsByTagName('use'))) {
    // A `<use>` inside an earlier copy was handled with that copy.
    if (use.isConnected === false || !root.contains(use)) continue;
    expand(use, 1, new Set());
  }
  if (!inlined) return untouched;

  let out: string;
  try {
    out = new tools.XMLSerializer().serializeToString(root);
  } catch {
    return untouched;
  }
  return { markup: out, inlined, left: doc.getElementsByTagName('use').length };
}
