// SPDX-License-Identifier: MPL-2.0
/** Public documentation paths within the immutable, signed web shell. */
export type ShellDocsPath =
  | { kind: 'invalid' }
  | { kind: 'missing' }
  | { kind: 'text'; body: string; contentType: string }
  | { kind: 'file'; candidates: string[] }
  | { kind: 'redirect'; candidates: string[]; location: string };

export const PRIVATE_ROBOTS_TXT = 'User-agent: *\nAllow: /\n';

/** True only when the instance itself is the canonical public lolly.tools origin. */
export function isPublicCanonicalOrigin(baseUrl: string | undefined): boolean {
  if (!baseUrl) return false;
  try { return new URL(baseUrl).origin === 'https://lolly.tools'; } catch { return false; }
}

/** null leaves an ordinary app or asset path to the existing shell handler. */
export function shellDocsPath(rel: string, opts: { publicSite?: boolean } = {}): ShellDocsPath | null {
  const publicSite = opts.publicSite === true;
  const path = rel.replace(/^\/+|\/+$/g, '');
  if (path === 'robots.txt') {
    return publicSite
      ? { kind: 'file', candidates: ['robots-lolly-tools.txt'] }
      : { kind: 'text', body: PRIVATE_ROBOTS_TXT, contentType: 'text/plain; charset=utf-8' };
  }
  if (path === 'sitemap.xml') {
    return publicSite
      ? { kind: 'redirect', candidates: ['info/sitemap.xml'], location: '/info/sitemap.xml' }
      : { kind: 'missing' };
  }
  if (path === 'info/sitemap.xml' && !publicSite) return { kind: 'missing' };
  const [root, ...parts] = path.split('/');
  if (root !== 'info' && root !== 'docs') return null;
  // Validate before filesystem normalization, including decoded URL separators.
  if (parts.some(part => !/^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/i.test(part))) return { kind: 'invalid' };
  if (!parts.length) return { kind: 'file', candidates: ['info/index.html'] };
  if (root === 'docs') {
    // The public shell's aliases cover flat, nested and localized article slugs.
    if (parts.length > 3 || parts.some(part => !/^[a-z0-9-]+$/.test(part))) return { kind: 'invalid' };
    return { kind: 'file', candidates: [`info/${parts.join('/')}.html`, `info/${parts.join('/')}/index.html`] };
  }
  const target = `info/${parts.join('/')}`;
  return { kind: 'file', candidates: /\.[a-z0-9]+$/i.test(target) ? [target] : [`${target}.html`, `${target}/index.html`] };
}
