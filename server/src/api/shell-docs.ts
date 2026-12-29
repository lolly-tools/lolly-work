// SPDX-License-Identifier: MPL-2.0
import type { IncomingMessage, ServerResponse } from 'node:http';
import { realpath, stat } from 'node:fs/promises';
import { resolve as resolvePath, sep } from 'node:path';
import { cachePolicy, publicStaticDeliveryClass } from '@lolly-tools/core/delivery-v1';
import type { InstanceConfig } from '../config/instance.ts';
import { shellDirectories } from '../lib/shell-release.ts';
import { contentType } from './app-support.ts';
import { sendFile } from './file-delivery.ts';
import { sendError, setDeliveryClass } from './router.ts';
import { shellSecurityHeaders } from './shell-headers.ts';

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

/** Serve public docs and discovery files from the signed shell, isolating non-canonical hosts from search. */
export async function serveShellDocs(
  req: IncomingMessage, res: ServerResponse, rel: string, instance: InstanceConfig['instance'],
): Promise<boolean> {
  const publicSite = isPublicCanonicalOrigin(instance.baseUrl);
  const robotsHeader: Record<string, string> = publicSite ? {} : { 'x-robots-tag': 'noindex, nofollow' };
  const doc = shellDocsPath(rel, { publicSite });
  if (!doc) return false;
  if (doc.kind === 'invalid') {
    sendError(res, 400, 'INVALID_INPUT', 'bad documentation path');
    return true;
  }
  if (doc.kind === 'missing') {
    res.writeHead(404, { ...robotsHeader, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'private, no-store' });
    res.end(req.method === 'HEAD' ? undefined : JSON.stringify({ error: { code: 'NOT_FOUND', message: 'no such public document' } }));
    return true;
  }
  if (doc.kind === 'text') {
    const body = Buffer.from(doc.body, 'utf8');
    res.writeHead(200, {
      ...shellSecurityHeaders(rel, undefined, instance.connectorOrigins),
      ...robotsHeader,
      'content-type': doc.contentType,
      'content-length': String(body.byteLength),
      'cache-control': 'public, max-age=300',
    });
    res.end(req.method === 'HEAD' ? undefined : body);
    return true;
  }
  try {
    const directories = shellDirectories(instance);
    for (const candidate of doc.candidates) {
      for (const directory of publicStaticDeliveryClass('/' + candidate) === 'public-immutable' ? directories : directories.slice(0, 1)) {
        const root = await realpath(directory);
        let target: string;
        let metadata: Awaited<ReturnType<typeof stat>>;
        try {
          target = await realpath(resolvePath(root, candidate));
          // The signed shell may be mounted through a release symlink, but a
          // document symlink must not expose files outside that release.
          if (!target.startsWith(root + sep)) break;
          metadata = await stat(target);
        } catch { continue; }
        if (!metadata.isFile()) continue;
        if (doc.kind === 'redirect') {
          res.writeHead(308, { ...shellSecurityHeaders(rel, undefined, instance.connectorOrigins), ...robotsHeader, location: doc.location, 'cache-control': 'public, max-age=300' });
          res.end();
        } else {
          const delivery = publicStaticDeliveryClass('/' + candidate);
          setDeliveryClass(res, delivery);
          await sendFile(req, res, directory, candidate, { contentType: contentType(candidate), ranges: true,
            headers: { ...shellSecurityHeaders(rel, undefined, instance.connectorOrigins), ...robotsHeader, 'cache-control': cachePolicy(delivery).cacheControl } });
        }
        return true;
      }
    }
  } catch { /* A missing shell mount is a missing public document. */ }
  sendError(res, 404, 'NOT_FOUND', 'no such public document');
  return true;
}
