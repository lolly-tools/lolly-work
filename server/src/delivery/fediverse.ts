// SPDX-License-Identifier: MPL-2.0
/** Fediverse servers with their own APIs: PeerTube, Misskey (and Sharkey) and Lemmy.
 *  Servers that speak Mastodon's API go through mastodon.ts. */
import {
  checkAllowedSocialFormats, composeSocialPostText, count, createSocialEgressFetch, definedCounts, extractDeliveryEditorial, getSocialProgress,
  jsonCredential, mediaFile, normalizeHashtags, plainToken, requireChoice, requiredId, requireOptions, resolveAltText, resolveLanguage,
  saveSocialProgress, socialJson, truncateGraphemes, validateHttpsServiceUrl, verifySocialDeliveryInput, withoutWarning, type SocialNetworkOptions,
} from './social-common.ts';
import { sha256Hex } from '../lib/crypto.ts';
import { deliveryFilename } from './s3.ts';
import type { DeliveryInput, DeliveryProvider } from './types.ts';

export const PEERTUBE_DELIVERY_FORMATS = ['mp4', 'webm'] as const;
export const MISSKEY_DELIVERY_FORMATS = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'mp4', 'webm', 'mp3'] as const;
export const LEMMY_DELIVERY_FORMATS = ['png', 'jpg', 'jpeg', 'webp', 'gif'] as const;

const PEERTUBE_PRIVACY = { public: 1, unlisted: 2, private: 3, internal: 4 } as const;
const MISSKEY_VISIBILITY = ['public', 'home', 'followers'] as const;

export interface PeertubeDeliveryOptions { instanceUrl: string; channelId: number; privacy?: keyof typeof PEERTUBE_PRIVACY; licence?: number; category?: number }
export interface MisskeyDeliveryOptions { instanceUrl: string; visibility?: (typeof MISSKEY_VISIBILITY)[number]; localOnly?: boolean }
export interface LemmyDeliveryOptions { instanceUrl: string; community: string }

const server = (value: unknown, label: string) => {
  const url = validateHttpsServiceUrl(value, `${label} delivery options.instanceUrl`, { noQuery: true });
  if (url.pathname !== '/') throw new Error(`${label} delivery options.instanceUrl must be the server address with no path`);
  return url.origin;
};

export function validatePeertubeDelivery(options: PeertubeDeliveryOptions, formats?: readonly string[]): void {
  requireOptions(options, 'peertube');
  server(options.instanceUrl, 'peertube');
  if (!Number.isSafeInteger(options.channelId) || options.channelId < 1) throw new Error('peertube delivery options.channelId must be the channel number');
  requireChoice(options.privacy, Object.keys(PEERTUBE_PRIVACY), 'peertube delivery options.privacy');
  for (const key of ['licence', 'category'] as const) {
    if (options[key] !== undefined && (!Number.isSafeInteger(options[key]) || options[key]! < 1)) throw new Error(`peertube delivery options.${key} must be a number`);
  }
  checkAllowedSocialFormats(formats, PEERTUBE_DELIVERY_FORMATS, 'peertube');
}

export function validateMisskeyDelivery(options: MisskeyDeliveryOptions, formats?: readonly string[]): void {
  requireOptions(options, 'misskey');
  server(options.instanceUrl, 'misskey');
  requireChoice(options.visibility, MISSKEY_VISIBILITY, 'misskey delivery options.visibility');
  if (options.localOnly !== undefined && typeof options.localOnly !== 'boolean') throw new Error('misskey delivery options.localOnly must be true or false');
  checkAllowedSocialFormats(formats, MISSKEY_DELIVERY_FORMATS, 'misskey');
}

export function validateLemmyDelivery(options: LemmyDeliveryOptions, formats?: readonly string[]): void {
  requireOptions(options, 'lemmy');
  server(options.instanceUrl, 'lemmy');
  if (typeof options.community !== 'string' || !/^[A-Za-z0-9_]{1,64}(?:@[A-Za-z0-9.-]{1,253})?$/.test(options.community)) {
    throw new Error('lemmy delivery options.community must be a community name, or name@server');
  }
  checkAllowedSocialFormats(formats, LEMMY_DELIVERY_FORMATS, 'lemmy');
}

const receiptFrom = (input: DeliveryInput) => {
  const prior = getSocialProgress(input);
  return prior?.phase === 'completed' && prior.remoteId
    ? { remoteId: prior.remoteId, ...(prior.url ? { url: prior.url } : {}), transformation: 'provider-managed' as const } : undefined;
};

/** Signed-in sessions, kept in memory so each post does not sign in again. */
const sessions = new Map<string, { token: string; until: number }>();
async function session(key: string, signIn: () => Promise<{ token: string; seconds: number }>): Promise<string> {
  const hit = sessions.get(key);
  if (hit && hit.until > Date.now()) return hit.token;
  const fresh = await signIn();
  sessions.set(key, { token: fresh.token, until: Date.now() + Math.max(0, fresh.seconds - 60) * 1000 });
  return fresh.token;
}

const formBody = (fields: Record<string, string>): RequestInit => ({
  method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body: new URLSearchParams(fields).toString(),
});
const jsonBody = (body: unknown, token?: string): RequestInit => ({
  method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body),
});

export function createPeertubeDeliveryProvider(options: PeertubeDeliveryOptions, secret: string | undefined, fetchImpl?: typeof fetch, network?: SocialNetworkOptions): DeliveryProvider {
  validatePeertubeDelivery(options);
  const cred = jsonCredential(secret, 'peertube', ['username', 'password']);
  const base = server(options.instanceUrl, 'peertube');
  const socialFetch = createSocialEgressFetch(fetchImpl, network);
  const token = () => session(`peertube:${base}:${sha256Hex(secret!)}`, async () => {
    const client = await socialJson<{ client_id?: unknown; client_secret?: unknown }>(socialFetch, `${base}/api/v1/oauth-clients/local`, { method: 'GET', headers: { accept: 'application/json' } }, 'peertube sign-in');
    if (typeof client.client_id !== 'string' || typeof client.client_secret !== 'string') throw new Error('peertube sign-in returned no client');
    const body = await socialJson<{ access_token?: unknown; expires_in?: unknown }>(socialFetch, `${base}/api/v1/users/token`, formBody({
      client_id: client.client_id, client_secret: client.client_secret, grant_type: 'password', response_type: 'code', username: cred.username, password: cred.password,
    }), 'peertube sign-in');
    if (typeof body.access_token !== 'string' || !body.access_token) throw new Error('peertube sign-in returned no token');
    return { token: body.access_token, seconds: count(body.expires_in) ?? 3600 };
  });
  /** The AI field arrived in PeerTube 9. */
  const hasAiField = async () => {
    try {
      const { serverVersion } = await socialJson<{ serverVersion?: unknown }>(socialFetch, `${base}/api/v1/config`, { method: 'GET', headers: { accept: 'application/json' } }, 'peertube version');
      return typeof serverVersion === 'string' && Number.parseInt(serverVersion, 10) >= 9;
    } catch { return false; }
  };
  return {
    kind: 'peertube',
    async deliver(input) {
      verifySocialDeliveryInput(input, PEERTUBE_DELIVERY_FORMATS, 'peertube');
      const done = receiptFrom(input);
      if (done) return done;
      const editorial = extractDeliveryEditorial(input);
      const auth = await token();
      const body = new FormData();
      const title = truncateGraphemes(editorial?.title ?? input.name, 120);
      body.append('name', title.length < 3 ? title.padEnd(3, '.') : title);
      body.append('channelId', String(options.channelId));
      body.append('privacy', String(PEERTUBE_PRIVACY[options.privacy ?? 'public']));
      body.append('waitTranscoding', 'true');
      body.append('description', composeSocialPostText(withoutWarning(editorial), input.name, 10_000));
      const language = resolveLanguage(input);
      if (language) body.append('language', language);
      if (options.licence) body.append('licence', String(options.licence));
      if (options.category) body.append('category', String(options.category));
      for (const tag of normalizeHashtags(editorial?.hashtags).map((value) => value.slice(1)).filter((value) => value.length >= 2 && value.length <= 30).slice(0, 5)) body.append('tags[]', tag);
      if (editorial?.contentWarning) { body.append('nsfw', 'true'); body.append('nsfwSummary', truncateGraphemes(editorial.contentWarning, 250)); }
      if (editorial?.aiGenerated && await hasAiField()) body.append('aiUsage', '3');
      body.append('videofile', mediaFile(input), deliveryFilename(input.name, input.format));
      await input.authorize?.();
      const out = await socialJson<{ video?: { uuid?: unknown } }>(socialFetch, `${base}/api/v1/videos/upload`,
        { method: 'POST', headers: { authorization: `Bearer ${auth}`, accept: 'application/json' }, body }, 'peertube upload');
      const remoteId = requiredId(out.video?.uuid, 'peertube upload');
      const url = `${base}/videos/watch/${remoteId}`;
      await saveSocialProgress(input, { phase: 'completed', remoteId, url });
      return { remoteId, url, transformation: 'provider-managed' };
    },
    async readResults(remoteId) {
      const auth = ['public', 'unlisted'].includes(options.privacy ?? 'public') ? undefined : await token();
      const body = await socialJson(socialFetch, `${base}/api/v1/videos/${encodeURIComponent(remoteId)}`, { method: 'GET', headers: { accept: 'application/json', ...(auth ? { authorization: `Bearer ${auth}` } : {}) } }, 'peertube results');
      return definedCounts({ views: count(body.views), likes: count(body.likes), comments: count(body.comments) });
    },
  };
}

export function createMisskeyDeliveryProvider(options: MisskeyDeliveryOptions, secret: string | undefined, fetchImpl?: typeof fetch, network?: SocialNetworkOptions): DeliveryProvider {
  validateMisskeyDelivery(options);
  const token = plainToken(secret, 'misskey');
  const base = server(options.instanceUrl, 'misskey');
  const socialFetch = createSocialEgressFetch(fetchImpl, network);
  const maxText = async () => {
    try { return Math.min(count((await socialJson(socialFetch, `${base}/api/meta`, jsonBody({ detail: false }), 'misskey limits')).maxNoteTextLength) || 3000, 100_000); } catch { return 3000; }
  };
  return {
    kind: 'misskey',
    async deliver(input) {
      verifySocialDeliveryInput(input, MISSKEY_DELIVERY_FORMATS, 'misskey');
      const done = receiptFrom(input);
      if (done) return done;
      const editorial = extractDeliveryEditorial(input);
      let mediaId = getSocialProgress(input)?.mediaId;
      if (!mediaId) {
        const body = new FormData();
        // The token field has to come before the file.
        body.append('i', token);
        body.append('name', deliveryFilename(input.name, input.format));
        body.append('comment', truncateGraphemes(resolveAltText(editorial, input.name), 512));
        body.append('isSensitive', String(Boolean(editorial?.contentWarning)));
        body.append('file', mediaFile(input), deliveryFilename(input.name, input.format));
        await input.authorize?.();
        const file = await socialJson<{ id?: unknown }>(socialFetch, `${base}/api/drive/files/create`, { method: 'POST', headers: { accept: 'application/json' }, body }, 'misskey upload');
        mediaId = requiredId(file.id, 'misskey upload');
        await saveSocialProgress(input, { phase: 'media-uploaded', mediaId });
      }
      const text = composeSocialPostText(withoutWarning(editorial), input.name, await maxText());
      await input.authorize?.();
      const out = await socialJson<{ createdNote?: { id?: unknown } }>(socialFetch, `${base}/api/notes/create`, jsonBody({
        i: token, text, fileIds: [mediaId], visibility: options.visibility ?? 'public',
        ...(options.localOnly ? { localOnly: true } : {}), ...(editorial?.contentWarning ? { cw: truncateGraphemes(editorial.contentWarning, 100) } : {}),
      }), 'misskey note');
      const remoteId = requiredId(out.createdNote?.id, 'misskey note');
      const url = `${base}/notes/${remoteId}`;
      await saveSocialProgress(input, { phase: 'completed', remoteId, url });
      return { remoteId, url, transformation: 'provider-managed' };
    },
    async readResults(remoteId) {
      const note = await socialJson(socialFetch, `${base}/api/notes/show`, jsonBody({ i: token, noteId: remoteId }), 'misskey results');
      const reactions = note.reactions && typeof note.reactions === 'object' ? sumReactions(note.reactions) : undefined;
      return definedCounts({ likes: count(note.reactionCount) ?? reactions, comments: count(note.repliesCount), shares: count(note.renoteCount) });
    },
  };
}
const sumReactions = (reactions: object) => Object.values(reactions).reduce<number>((total, value) => total + (count(value) ?? 0), 0);

export function createLemmyDeliveryProvider(options: LemmyDeliveryOptions, secret: string | undefined, fetchImpl?: typeof fetch, network?: SocialNetworkOptions): DeliveryProvider {
  validateLemmyDelivery(options);
  const cred = jsonCredential(secret, 'lemmy', ['username', 'password']);
  const base = server(options.instanceUrl, 'lemmy');
  const socialFetch = createSocialEgressFetch(fetchImpl, network);
  const token = () => session(`lemmy:${base}:${sha256Hex(secret!)}`, async () => {
    const body = await socialJson<{ jwt?: unknown }>(socialFetch, `${base}/api/v3/user/login`, jsonBody({ username_or_email: cred.username, password: cred.password }), 'lemmy sign-in');
    if (typeof body.jwt !== 'string' || !body.jwt) throw new Error('lemmy sign-in returned no token');
    return { token: body.jwt, seconds: 12 * 3600 };
  });
  return {
    kind: 'lemmy',
    async deliver(input) {
      verifySocialDeliveryInput(input, LEMMY_DELIVERY_FORMATS, 'lemmy');
      const done = receiptFrom(input);
      if (done) return done;
      const auth = await token();
      const editorial = extractDeliveryEditorial(input);
      const found = await socialJson<{ community_view?: { community?: { id?: unknown } } }>(socialFetch,
        `${base}/api/v3/community?name=${encodeURIComponent(options.community)}`, { method: 'GET', headers: { accept: 'application/json', authorization: `Bearer ${auth}` } }, 'lemmy community');
      const communityId = count(found.community_view?.community?.id);
      if (communityId === undefined) throw new Error('lemmy community was not found');
      let file = getSocialProgress(input)?.mediaId;
      if (!file) {
        const body = new FormData();
        body.append('images[]', mediaFile(input), deliveryFilename(input.name, input.format));
        await input.authorize?.();
        const uploaded = await socialJson<{ files?: Array<{ file?: unknown }> }>(socialFetch, `${base}/pictrs/image`,
          { method: 'POST', headers: { accept: 'application/json', authorization: `Bearer ${auth}` }, body }, 'lemmy upload');
        file = requiredId(uploaded.files?.[0]?.file, 'lemmy upload');
        await saveSocialProgress(input, { phase: 'media-uploaded', mediaId: file });
      }
      const text = composeSocialPostText(editorial, '', 10_000);
      await input.authorize?.();
      const out = await socialJson<{ post_view?: { post?: { id?: unknown } } }>(socialFetch, `${base}/api/v3/post`, jsonBody({
        name: truncateGraphemes((editorial?.title ?? input.name).replace(/\s+/g, ' '), 200), community_id: communityId,
        url: `${base}/pictrs/image/${file}`, alt_text: truncateGraphemes(resolveAltText(editorial, input.name), 1500),
        ...(text ? { body: text } : {}),
      }, auth), 'lemmy post');
      const remoteId = requiredId(out.post_view?.post?.id, 'lemmy post');
      const url = `${base}/post/${remoteId}`;
      await saveSocialProgress(input, { phase: 'completed', remoteId, url });
      return { remoteId, url, transformation: 'provider-managed' };
    },
    async readResults(remoteId) {
      const body = await socialJson<{ post_view?: { counts?: Record<string, unknown> } }>(socialFetch, `${base}/api/v3/post?id=${encodeURIComponent(remoteId)}`, { method: 'GET', headers: { accept: 'application/json' } }, 'lemmy results');
      const counts = body.post_view?.counts;
      return counts ? definedCounts({ likes: count(counts.upvotes), comments: count(counts.comments) }) : null;
    },
  };
}
