// SPDX-License-Identifier: MPL-2.0
/**
 * Render again with the parts an earlier render used, or not at all.
 *
 * A request can name one of the caller's finished renders in `lockTo`. Work copies what that
 * render's receipt recorded into the new request, renders, and compares. When a tool, engine,
 * design system, policy or library file changed since, the render fails and says which, rather
 * than handing back a file that quietly differs.
 *
 * It refuses change. It cannot bring an old version back. It covers what a receipt records:
 * system fonts, and resources a remote worker did not report, stay outside it, and the
 * receipt's own `limitations` say so. Inputs may differ, so a template can be filled with new
 * words, and a library file only one of the two renders used is not a difference.
 */
import type { RenderEvidence } from './evidence.ts';

export interface RenderLock {
  /** The render whose parts these are. */
  render: string;
  tool: { id: string; version: string; sourceHash: string };
  engine: string;
  design: string | null;
  policy: string;
  renderer: string;
  /** Library file to digest. */
  assets: Record<string, string>;
  /** Tool, catalog and font files a remote worker fetched, by path, to digest. */
  resources: Record<string, string>;
}

/** Only addresses whose content is the instance's own. A page or API answer can differ on every visit. */
function resourcePath(url: string): string | null {
  let path: string;
  try { path = new URL(url).pathname; } catch { return null; }
  return /^\/(?:catalog|tools)\//.test(path) || /\.(?:woff2?|ttf|otf)$/.test(path) ? path : null;
}

/** What a receipt recorded, or null for one made before design and policy were recorded. */
export function renderLock(render: string, evidence: RenderEvidence): RenderLock | null {
  if (!evidence.resolved) return null;
  const resources: Record<string, string> = {};
  for (const item of evidence.worker?.resources ?? []) { const path = resourcePath(item.url); if (path) resources[path] = item.sha256; }
  return {
    render, tool: { id: evidence.tool.id, version: evidence.tool.version, sourceHash: evidence.tool.sourceHash }, engine: evidence.engine.version,
    design: evidence.resolved.designRevision, policy: evidence.resolved.effectivePolicySha256, renderer: evidence.context.renderer,
    assets: Object.fromEntries(evidence.assets.map((a) => [`${a.source}:${a.id}:${a.format}`, a.sha256])), resources,
  };
}

/** What differs, in words, and whether the new receipt says enough to compare. */
export function lockDifferences(lock: RenderLock, evidence: RenderEvidence | undefined): string[] {
  const now = evidence && renderLock('', evidence);
  if (!now) return ['this render recorded too little to compare'];
  const out: string[] = [];
  if (now.tool.id !== lock.tool.id) out.push(`the tool is ${now.tool.id}, not ${lock.tool.id}`);
  else if (now.tool.sourceHash !== lock.tool.sourceHash) out.push(now.tool.version === lock.tool.version ? `the tool's files (still version ${now.tool.version})` : `the tool (${lock.tool.version} to ${now.tool.version})`);
  if (now.engine !== lock.engine) out.push(`the engine (${lock.engine} to ${now.engine})`);
  if (now.design !== lock.design) out.push('the design system');
  if (now.policy !== lock.policy) out.push('the policy that applies to this caller');
  if (now.renderer !== lock.renderer) out.push(`where it was drawn (${lock.renderer} to ${now.renderer})`);
  const changed = (before: Record<string, string>, after: Record<string, string>) => Object.keys(before).filter((key) => Object.hasOwn(after, key) && after[key] !== before[key]);
  for (const key of changed(lock.assets, now.assets)) out.push(`the library file ${key.split(':').slice(1, -1).join(':')}`);
  for (const key of changed(lock.resources, now.resources)) out.push(`the file ${key}`);
  return out;
}

/** One sentence that fits a stored failure, naming the first few differences. */
export function lockRefusal(lock: RenderLock, differences: readonly string[]): string {
  const shown = differences.slice(0, 5).map((d) => d.slice(0, 60)).join(', ');
  return `Changed since ${lock.render}: ${shown}${differences.length > 5 ? ` and ${differences.length - 5} more` : ''}. Nothing was made. Render without lockTo to use the current versions.`;
}
