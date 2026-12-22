// SPDX-License-Identifier: MPL-2.0
import { getAccessToken, parseOAuthCredential } from '../catalog/providers/oauth.ts';
import {
  checkAllowedSocialFormats, composeSocialPostText, count, createSocialEgressFetch, definedCounts, extractDeliveryEditorial, getSocialProgress,
  mediaBody, normalizeHashtags, readBoundedResponseText, requireChoice, requiredId, requireOptions, resolveLanguage, saveSocialProgress,
  socialJson, truncateGraphemes, validateHttpsServiceUrl, verifySocialDeliveryInput, type SocialNetworkOptions,
} from './social-common.ts';
import type { DeliveryInput, DeliveryProvider } from './types.ts';

export const YOUTUBE_DELIVERY_FORMATS = ['mp4', 'webm'] as const;
const PRIVACY = ['public', 'unlisted', 'private'] as const;
/** Every chunk but the last must be a multiple of 256 KiB. */
const CHUNK = 8 * 1024 * 1024;

export interface YoutubeDeliveryOptions {
  channelId: string;
  /** YouTube requires a stated answer for every upload. */
  madeForKids: boolean;
  privacy?: (typeof PRIVACY)[number];
  categoryId?: string;
  notifySubscribers?: boolean;
}

export function validateYoutubeDelivery(options: YoutubeDeliveryOptions, formats?: readonly string[]): void {
  requireOptions(options, 'youtube');
  if (typeof options.channelId !== 'string' || !/^UC[A-Za-z0-9_-]{22}$/.test(options.channelId)) throw new Error('youtube delivery options.channelId must be the channel id that starts with UC');
  if (typeof options.madeForKids !== 'boolean') throw new Error('youtube delivery options.madeForKids must be true or false');
  requireChoice(options.privacy, PRIVACY, 'youtube delivery options.privacy');
  if (options.categoryId !== undefined && !/^\d{1,3}$/.test(options.categoryId)) throw new Error('youtube delivery options.categoryId must be a number in quotes');
  if (options.notifySubscribers !== undefined && typeof options.notifySubscribers !== 'boolean') throw new Error('youtube delivery options.notifySubscribers must be true or false');
  checkAllowedSocialFormats(formats, YOUTUBE_DELIVERY_FORMATS, 'youtube');
}

const withoutAngles = (text: string) => text.replace(/[<>]/g, '');

/** YouTube limits descriptions by bytes and all tags together by characters. */
export function youtubeDescription(text: string): string {
  let out = withoutAngles(text);
  for (let limit = 5000; Buffer.byteLength(out) > 5000; limit -= 100) out = truncateGraphemes(withoutAngles(text), limit);
  return out;
}

function youtubeTags(hashtags: readonly string[] | undefined): string[] {
  const out: string[] = [];
  let used = 0;
  for (const tag of normalizeHashtags(hashtags).map((value) => value.slice(1))) {
    used += tag.length + 1;
    if (used > 480) break;
    out.push(tag);
  }
  return out;
}

export function createYoutubeDeliveryProvider(options: YoutubeDeliveryOptions, secret: string | undefined, fetchImpl?: typeof fetch, network?: SocialNetworkOptions): DeliveryProvider {
  validateYoutubeDelivery(options);
  const cred = parseOAuthCredential(secret);
  const socialFetch = createSocialEgressFetch(fetchImpl, network);
  const token = () => getAccessToken({ providerId: `delivery:youtube:${options.channelId}`, cred, tokenUrl: 'https://oauth2.googleapis.com/token', fetchImpl: socialFetch });

  /** Bytes the session holds, or the finished video when the reply was lost. */
  const uploadState = async (session: string, auth: string, total: number): Promise<{ next: number } | { body: string }> => {
    const res = await socialFetch(session, { method: 'PUT', headers: { authorization: `Bearer ${auth}`, 'content-range': `bytes */${total}` } });
    const text = await readBoundedResponseText(res, 'youtube upload status');
    if (res.ok) return { body: text };
    if (res.status !== 308) throw new Error(`youtube upload stopped (${res.status})`);
    const last = /-(\d+)$/.exec(res.headers.get('range') ?? '')?.[1];
    return { next: last ? Number(last) + 1 : 0 };
  };

  const upload = async (session: string, auth: string, input: DeliveryInput): Promise<string> => {
    const total = input.bytes.byteLength;
    let start = 0;
    for (let failures = 0; start < total;) {
      const end = Math.min(start + CHUNK, total);
      let res: Response | undefined;
      try {
        res = await socialFetch(session, {
          method: 'PUT',
          headers: { authorization: `Bearer ${auth}`, 'content-type': input.contentType, 'content-range': `bytes ${start}-${end - 1}/${total}` },
          body: mediaBody(input, start, end),
        });
      } catch (error) { if (++failures > 3) throw error; }
      if (res?.ok) return readBoundedResponseText(res, 'youtube upload');
      if (res && res.status !== 308 && res.status < 500) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`youtube upload failed (${res.status})`);
      }
      await res?.body?.cancel().catch(() => {});
      if (res?.status === 308) {
        const last = /-(\d+)$/.exec(res.headers.get('range') ?? '')?.[1];
        const next = last ? Number(last) + 1 : 0;
        if (next <= start && ++failures > 3) break;
        start = next;
        continue;
      }
      if (res && ++failures > 3) break;
      const state = await uploadState(session, auth, total);
      if ('body' in state) return state.body;
      start = state.next;
    }
    throw new Error('youtube upload did not finish');
  };

  return {
    kind: 'youtube',
    async deliver(input) {
      verifySocialDeliveryInput(input, YOUTUBE_DELIVERY_FORMATS, 'youtube');
      const receipt = (id: string) => ({ remoteId: id, url: `https://www.youtube.com/watch?v=${id}`, transformation: 'provider-managed' as const });
      const prior = getSocialProgress(input);
      if (prior?.phase === 'completed' && prior.remoteId) return receipt(prior.remoteId);
      const editorial = extractDeliveryEditorial(input);
      const language = resolveLanguage(input);
      const tags = youtubeTags(editorial?.hashtags);
      const auth = await token();
      const owned = await socialJson<{ items?: Array<{ id?: unknown }> }>(
        socialFetch, 'https://youtube.googleapis.com/youtube/v3/channels?part=id&mine=true',
        { method: 'GET', headers: { authorization: `Bearer ${auth}`, accept: 'application/json' } }, 'youtube channel check');
      if (!owned.items?.some((item) => item.id === options.channelId)) throw new Error('the YouTube credential belongs to another channel than options.channelId');
      const query = new URLSearchParams({ uploadType: 'resumable', part: 'snippet,status', ...(options.notifySubscribers === false ? { notifySubscribers: 'false' } : {}) });
      await input.authorize?.();
      const opened = await socialFetch(`https://www.googleapis.com/upload/youtube/v3/videos?${query}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${auth}`, 'content-type': 'application/json; charset=UTF-8',
          'x-upload-content-length': String(input.bytes.byteLength), 'x-upload-content-type': input.contentType,
        },
        body: JSON.stringify({
          snippet: {
            title: truncateGraphemes(withoutAngles(editorial?.title ?? input.name).trim() || 'Untitled', 100).slice(0, 100),
            description: youtubeDescription(composeSocialPostText(editorial, input.name, 5000)),
            ...(tags.length ? { tags } : {}),
            ...(options.categoryId ? { categoryId: options.categoryId } : {}),
            ...(language ? { defaultLanguage: language } : {}),
          },
          status: {
            privacyStatus: options.privacy ?? 'public', selfDeclaredMadeForKids: options.madeForKids,
            ...(editorial?.aiGenerated ? { containsSyntheticMedia: true } : {}),
          },
        }),
      });
      await opened.body?.cancel().catch(() => {});
      if (!opened.ok) throw new Error(`youtube upload could not start (${opened.status})`);
      const session = validateHttpsServiceUrl(opened.headers.get('location'), 'youtube upload address');
      if (!/(?:^|\.)googleapis\.com$/.test(session.hostname)) throw new Error('youtube upload address is not a Google address');
      const text = await upload(session.toString(), auth, input);
      let id: string;
      try { id = requiredId((JSON.parse(text) as { id?: unknown }).id, 'youtube upload'); } catch { throw new Error('youtube upload returned no video id'); }
      await saveSocialProgress(input, { phase: 'completed', remoteId: id });
      return receipt(id);
    },
    async readResults(remoteId) {
      const body = await socialJson<{ items?: Array<{ statistics?: Record<string, unknown> }> }>(
        socialFetch, `https://youtube.googleapis.com/youtube/v3/videos?part=statistics&id=${encodeURIComponent(remoteId)}`,
        { method: 'GET', headers: { authorization: `Bearer ${await token()}`, accept: 'application/json' } }, 'youtube results');
      const stats = body.items?.[0]?.statistics;
      return stats ? definedCounts({ views: count(stats.viewCount), likes: count(stats.likeCount), comments: count(stats.commentCount) }) : null;
    },
  };
}
