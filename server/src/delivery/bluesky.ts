// SPDX-License-Identifier: MPL-2.0
import {
  checkAllowedSocialFormats,
  composeSocialPostText,
  count,
  createSocialEgressFetch,
  definedCounts,
  extractDeliveryEditorial,
  getSocialProgress,
  readBoundedJson,
  resolveAltText,
  resolveLanguage,
  saveSocialProgress,
  socialJson,
  sumCounts,
  validateHttpsServiceUrl,
  verifySocialDeliveryInput,
  type SocialNetworkOptions,
} from './social-common.ts';
import type { DeliveryInput, DeliveryProvider } from './types.ts';

export const BLUESKY_DELIVERY_FORMATS = ['png', 'jpg', 'jpeg', 'webp'] as const;
export const BLUESKY_DEFAULT_MAX_BYTES = 1_000_000;
export const BLUESKY_MAX_GRAPHEMES = 300;
const DEFAULT_BSKY_SERVICE_URL = 'https://bsky.social';
const SAFE_HANDLE_OR_DID = /^[A-Za-z0-9._:-]{1,253}$/;
const SAFE_RKEY = /^[A-Za-z0-9._~-]{1,128}$/;

export interface BlueskyDeliveryOptions {
  serviceUrl?: string;
  handle?: string;
  maxBytes?: number;
}

export interface BlueskyFacet {
  index: { byteStart: number; byteEnd: number };
  features: Array<
    | { $type: 'app.bsky.richtext.facet#link'; uri: string }
    | { $type: 'app.bsky.richtext.facet#tag'; tag: string }
  >;
}

export function validateBlueskyDelivery(options: BlueskyDeliveryOptions, formats?: readonly string[]): void {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('bluesky delivery options must be an object');
  }
  if (options.serviceUrl !== undefined) {
    validateHttpsServiceUrl(options.serviceUrl, 'bluesky delivery options.serviceUrl', { noQuery: true });
  }
  if (options.handle !== undefined) {
    if (typeof options.handle !== 'string' || !SAFE_HANDLE_OR_DID.test(options.handle.trim())) {
      throw new Error('bluesky delivery options.handle is invalid');
    }
  }
  checkAllowedSocialFormats(formats, BLUESKY_DELIVERY_FORMATS, 'bluesky');
}

export function parseBlueskyCredential(secret: string | undefined): { identifier: string; appPassword: string } {
  if (!secret?.trim()) throw new Error('bluesky delivery requires an identifier and app password credential');
  const trimmed = secret.trim();
  if (trimmed.startsWith('{')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error('bluesky JSON credential is invalid');
    }
    const obj = parsed as { identifier?: unknown; appPassword?: unknown };
    const identifier = typeof obj?.identifier === 'string' ? obj.identifier.trim() : '';
    const appPassword = typeof obj?.appPassword === 'string' ? obj.appPassword.trim() : '';
    if (!identifier || !appPassword || /[\r\n]/.test(identifier) || /[\r\n]/.test(appPassword)) {
      throw new Error('bluesky JSON credential requires identifier and appPassword');
    }
    return { identifier, appPassword };
  }
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx <= 0 || colonIdx === trimmed.length - 1) {
    throw new Error('bluesky credential must be "identifier:appPassword" or JSON {"identifier","appPassword"}');
  }
  const identifier = trimmed.slice(0, colonIdx).trim();
  const appPassword = trimmed.slice(colonIdx + 1).trim();
  if (!identifier || !appPassword || /[\r\n]/.test(identifier) || /[\r\n]/.test(appPassword)) {
    throw new Error('bluesky credential identifier or appPassword is invalid');
  }
  return { identifier, appPassword };
}

function utf8ByteIndexMap(text: string): number[] {
  const offsets = new Array<number>(text.length + 1);
  let bytePos = 0;
  let i = 0;
  while (i < text.length) {
    offsets[i] = bytePos;
    const cp = text.codePointAt(i)!;
    const codeUnits = cp > 0xffff ? 2 : 1;
    const utf8Len = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (codeUnits === 2) {
      offsets[i + 1] = bytePos + 2;
    }
    bytePos += utf8Len;
    i += codeUnits;
  }
  offsets[text.length] = bytePos;
  return offsets;
}

export function buildBlueskyFacets(text: string): BlueskyFacet[] {
  if (!text) return [];
  const byteAt = utf8ByteIndexMap(text);
  const facets: BlueskyFacet[] = [];
  const occupied: Array<[number, number]> = [];

  const overlaps = (start: number, end: number) =>
    occupied.some(([s, e]) => start < e && end > s);

  const linkRegex = /https?:\/\/[^\s<>()"']+/giu;
  let match: RegExpExecArray | null;
  while ((match = linkRegex.exec(text)) !== null) {
    let raw = match[0];
    while (raw.length > 0 && /[.,;:!?)\]]$/.test(raw)) {
      if (raw.endsWith(')') && (raw.match(/\(/g)?.length ?? 0) >= (raw.match(/\)/g)?.length ?? 0)) break;
      raw = raw.slice(0, -1);
    }
    try {
      const parsed = new URL(raw);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') continue;
    } catch {
      continue;
    }
    const charStart = match.index;
    const charEnd = charStart + raw.length;
    const byteStart = byteAt[charStart]!;
    const byteEnd = byteAt[charEnd]!;
    if (byteEnd > byteStart && !overlaps(byteStart, byteEnd)) {
      occupied.push([byteStart, byteEnd]);
      facets.push({
        index: { byteStart, byteEnd },
        features: [{ $type: 'app.bsky.richtext.facet#link', uri: raw }],
      });
    }
  }

  const tagRegex = /(^|[\s([{"'])(#([\p{L}\p{N}_][\p{L}\p{N}_-]{0,63}))(?![\p{L}\p{N}_-])/gu;
  while ((match = tagRegex.exec(text)) !== null) {
    const prefix = match[1] ?? '';
    const fullTag = match[2]!;
    const bareTag = match[3]!;
    if (/^\d+$/.test(bareTag)) continue;
    const charStart = match.index + prefix.length;
    const charEnd = charStart + fullTag.length;
    const byteStart = byteAt[charStart]!;
    const byteEnd = byteAt[charEnd]!;
    if (byteEnd > byteStart && !overlaps(byteStart, byteEnd)) {
      occupied.push([byteStart, byteEnd]);
      facets.push({
        index: { byteStart, byteEnd },
        features: [{ $type: 'app.bsky.richtext.facet#tag', tag: bareTag }],
      });
    }
  }

  facets.sort((a, b) => a.index.byteStart - b.index.byteStart);
  return facets;
}

export function atUriToBlueskyPostUrl(atUri: string, preferredHandle?: string): string | undefined {
  const m = /^at:\/\/([^/]+)\/app\.bsky\.feed\.post\/([^/?#]+)$/.exec(atUri.trim());
  if (!m) return undefined;
  const repoDid = m[1]!;
  const rkey = m[2]!;
  if (!SAFE_RKEY.test(rkey)) return undefined;
  const candidate = preferredHandle?.trim().replace(/^@/, '') || repoDid;
  const actor = SAFE_HANDLE_OR_DID.test(candidate) ? candidate : repoDid;
  if (!SAFE_HANDLE_OR_DID.test(actor)) return undefined;
  return `https://bsky.app/profile/${actor}/post/${rkey}`;
}

export function createBlueskyDeliveryProvider(
  options: BlueskyDeliveryOptions,
  secret: string | undefined,
  fetchImpl?: typeof fetch,
  network?: SocialNetworkOptions & { now?: () => Date },
): DeliveryProvider {
  validateBlueskyDelivery(options);
  const cred = parseBlueskyCredential(secret);
  const serviceBase = validateHttpsServiceUrl(
    options.serviceUrl ?? DEFAULT_BSKY_SERVICE_URL,
    'bluesky delivery options.serviceUrl',
    { noQuery: true },
  ).toString().replace(/\/+$/, '');
  const socialFetch = createSocialEgressFetch(fetchImpl, network);
  const maxBytes = options.maxBytes ?? BLUESKY_DEFAULT_MAX_BYTES;
  const nowFn = network?.now ?? (() => new Date());

  return {
    kind: 'bluesky',

    async deliver(input: DeliveryInput) {
      verifySocialDeliveryInput(input, BLUESKY_DELIVERY_FORMATS, 'bluesky', maxBytes);

      const prior = getSocialProgress(input);
      let did = prior?.did;
      let handle = prior?.handle ?? options.handle?.trim();
      let blob = prior?.blob;
      let uri = prior?.uri;
      let cid = prior?.cid;

      if (uri) {
        const existingUrl = atUriToBlueskyPostUrl(uri, options.handle?.trim() || handle || did);
        return {
          remoteId: uri,
          ...(existingUrl ? { url: existingUrl } : {}),
          transformation: 'provider-managed',
        };
      }

      const sessionRes = await socialFetch(`${serviceBase}/xrpc/com.atproto.server.createSession`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ identifier: cred.identifier, password: cred.appPassword }),
      });
      if (!sessionRes.ok) {
        await sessionRes.body?.cancel().catch(() => {});
        throw new Error(`bluesky createSession failed (${sessionRes.status})`);
      }
      const sessionData = await readBoundedJson<{ accessJwt?: unknown; did?: unknown; handle?: unknown }>(
        sessionRes,
        'bluesky createSession',
      );
      const accessJwt = typeof sessionData.accessJwt === 'string' ? sessionData.accessJwt.trim() : '';
      const resolvedDid = typeof sessionData.did === 'string' && sessionData.did.trim() ? sessionData.did.trim() : did;
      const resolvedHandle = typeof sessionData.handle === 'string' && sessionData.handle.trim()
        ? sessionData.handle.trim()
        : handle;
      if (!accessJwt || !resolvedDid) {
        throw new Error('bluesky createSession returned no accessJwt or did');
      }
      did = resolvedDid;
      handle = resolvedHandle;
      await saveSocialProgress(input, {
        phase: blob ? 'blob-uploaded' : 'session',
        did,
        ...(handle ? { handle } : {}),
        ...(blob ? { blob } : {}),
      });

      if (!blob) {
        await input.authorize?.();
        const blobRes = await socialFetch(`${serviceBase}/xrpc/com.atproto.repo.uploadBlob`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${accessJwt}`,
            'content-type': input.contentType,
            'content-length': String(input.bytes.byteLength),
            accept: 'application/json',
          },
          body: Buffer.from(input.bytes.buffer, input.bytes.byteOffset, input.bytes.byteLength),
        });
        if (!blobRes.ok) {
          await blobRes.body?.cancel().catch(() => {});
          throw new Error(`bluesky uploadBlob failed (${blobRes.status})`);
        }
        const blobData = await readBoundedJson<{ blob?: unknown }>(blobRes, 'bluesky uploadBlob');
        if (!blobData.blob || typeof blobData.blob !== 'object' || Array.isArray(blobData.blob)) {
          throw new Error('bluesky uploadBlob returned no blob descriptor');
        }
        blob = blobData.blob as Record<string, unknown>;
        await saveSocialProgress(input, {
          phase: 'blob-uploaded',
          did,
          ...(handle ? { handle } : {}),
          blob,
        });
      }

      const editorial = extractDeliveryEditorial(input);
      const text = composeSocialPostText(editorial, input.name, BLUESKY_MAX_GRAPHEMES);
      const facets = buildBlueskyFacets(text);
      const alt = resolveAltText(editorial, input.name);

      await input.authorize?.();
      const postRes = await socialFetch(`${serviceBase}/xrpc/com.atproto.repo.createRecord`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${accessJwt}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({
          repo: did,
          collection: 'app.bsky.feed.post',
          record: {
            $type: 'app.bsky.feed.post',
            text,
            createdAt: nowFn().toISOString(),
            ...(resolveLanguage(input) ? { langs: [resolveLanguage(input)] } : {}),
            ...(facets.length ? { facets } : {}),
            embed: {
              $type: 'app.bsky.embed.images',
              images: [{ alt, image: blob }],
            },
          },
        }),
      });
      if (!postRes.ok) {
        await postRes.body?.cancel().catch(() => {});
        throw new Error(`bluesky createRecord failed (${postRes.status})`);
      }
      const postData = await readBoundedJson<{ uri?: unknown; cid?: unknown }>(postRes, 'bluesky createRecord');
      uri = typeof postData.uri === 'string' ? postData.uri.trim() : '';
      cid = typeof postData.cid === 'string' ? postData.cid.trim() : undefined;
      if (!uri) {
        throw new Error('bluesky createRecord returned no post uri');
      }

      const postUrl = atUriToBlueskyPostUrl(uri, options.handle?.trim() || handle || did);
      await saveSocialProgress(input, {
        phase: 'completed',
        remoteId: uri,
        did,
        ...(handle ? { handle } : {}),
        blob,
        uri,
        ...(cid ? { cid } : {}),
        ...(postUrl ? { url: postUrl } : {}),
      });

      return {
        remoteId: uri,
        ...(postUrl ? { url: postUrl } : {}),
        transformation: 'provider-managed',
      };
    },

    async readResults(remoteId) {
      const body = await socialJson<{ posts?: Array<Record<string, unknown>> }>(socialFetch,
        `https://public.api.bsky.app/xrpc/app.bsky.feed.getPosts?uris=${encodeURIComponent(remoteId)}`,
        { method: 'GET', headers: { accept: 'application/json' } }, 'bluesky results');
      const post = body.posts?.[0];
      return post ? definedCounts({
        likes: count(post.likeCount), comments: count(post.replyCount),
        shares: sumCounts(post.repostCount, post.quoteCount), saves: count(post.bookmarkCount),
      }) : null;
    },
  };
}
