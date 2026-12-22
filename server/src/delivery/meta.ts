// SPDX-License-Identifier: MPL-2.0
/** Facebook Pages, Instagram and Threads. All three publish through Meta's Graph APIs. */
import {
  checkAllowedSocialFormats, composeSocialPostText, count, createSocialEgressFetch, definedCounts, extractDeliveryEditorial,
  getSocialProgress, mediaBody, mediaFile, optionalHttpsUrl, plainToken, pollUntilReady, requireChoice, requiredId, requireOptions,
  requirePublicMediaUrl, resolveAltText, saveSocialProgress, socialJson, sumCounts, truncateGraphemes, validateHttpsServiceUrl,
  validatePolling, verifySocialDeliveryInput, type SocialNetworkOptions, type SocialPollOptions,
} from './social-common.ts';
import { rotatingToken } from './social-tokens.ts';
import { deliveryFilename } from './s3.ts';
import type { DeliveryInput, DeliveryProvider } from './types.ts';

const GRAPH_VERSION = 'v27.0';
const DAY = 24 * 3600_000;
const ID = /^\d{1,32}$/;

export const FACEBOOK_DELIVERY_FORMATS = ['png', 'jpg', 'jpeg', 'gif', 'mp4'] as const;
export const INSTAGRAM_DELIVERY_FORMATS = ['jpg', 'jpeg', 'mp4'] as const;
export const THREADS_DELIVERY_FORMATS = ['png', 'jpg', 'jpeg', 'mp4'] as const;

interface MetaOptions extends SocialPollOptions { graphVersion?: string }
export interface FacebookDeliveryOptions extends MetaOptions { pageId: string; videoAs?: 'video' | 'reel' }
export interface InstagramDeliveryOptions extends MetaOptions { userId: string; login?: 'instagram' | 'facebook' }
export interface ThreadsDeliveryOptions extends SocialPollOptions { userId: string }

function validateMeta(options: MetaOptions, id: unknown, idName: string, label: string): void {
  requireOptions(options, label);
  if (typeof id !== 'string' || !ID.test(id)) throw new Error(`${label} delivery options.${idName} must be the numeric account id, in quotes`);
  if (options.graphVersion !== undefined && !/^v\d{1,3}\.\d$/.test(options.graphVersion)) {
    throw new Error(`${label} delivery options.graphVersion must look like "${GRAPH_VERSION}"`);
  }
  validatePolling(options, label);
}

export function validateFacebookDelivery(options: FacebookDeliveryOptions, formats?: readonly string[]): void {
  validateMeta(options, options?.pageId, 'pageId', 'facebook');
  requireChoice(options.videoAs, ['video', 'reel'], 'facebook delivery options.videoAs');
  checkAllowedSocialFormats(formats, FACEBOOK_DELIVERY_FORMATS, 'facebook');
}

export function validateInstagramDelivery(options: InstagramDeliveryOptions, formats?: readonly string[]): void {
  validateMeta(options, options?.userId, 'userId', 'instagram');
  requireChoice(options.login, ['instagram', 'facebook'], 'instagram delivery options.login');
  checkAllowedSocialFormats(formats, INSTAGRAM_DELIVERY_FORMATS, 'instagram');
}

export function validateThreadsDelivery(options: ThreadsDeliveryOptions, formats?: readonly string[]): void {
  validateMeta(options, options?.userId, 'userId', 'threads');
  checkAllowedSocialFormats(formats, THREADS_DELIVERY_FORMATS, 'threads');
}

const form = (token: string, fields: Record<string, string | undefined>): RequestInit => ({
  method: 'POST',
  headers: { authorization: `Bearer ${token}`, 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
  body: new URLSearchParams(Object.entries(fields).filter((entry): entry is [string, string] => entry[1] !== undefined)).toString(),
});
const get = (token: string): RequestInit => ({ method: 'GET', headers: { authorization: `Bearer ${token}`, accept: 'application/json' } });

/** Metrics arrive as a list; each platform names its own. */
function insightValues(body: { data?: unknown }): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const item of Array.isArray(body.data) ? body.data as Array<Record<string, unknown>> : []) {
    const values = item.values as Array<{ value?: unknown }> | undefined;
    const total = item.total_value as { value?: unknown } | undefined;
    if (typeof item.name === 'string') out[item.name] = total?.value ?? values?.[0]?.value;
  }
  return out;
}

/** Instagram and Threads tokens last 60 days and can be renewed once they are a day old. */
function longLivedToken(kind: 'instagram' | 'threads', account: string, secret: string, socialFetch: typeof fetch, network?: SocialNetworkOptions): Promise<string> {
  const [base, grant] = kind === 'instagram'
    ? ['https://graph.instagram.com/refresh_access_token', 'ig_refresh_token']
    : ['https://graph.threads.com/refresh_access_token', 'th_refresh_token'];
  return rotatingToken({
    scope: `delivery:${kind}:${account}`,
    secret,
    ...(network?.credentials ? { store: network.credentials } : {}),
    initial: { accessToken: secret },
    due: (token, now) => (token.expiresAt === undefined || token.expiresAt - now < 30 * DAY) && (token.triedAt === undefined || now - token.triedAt > DAY),
    usable: (token, now) => token.expiresAt === undefined || token.expiresAt > now,
    refresh: async (token) => {
      const query = new URLSearchParams({ grant_type: grant, access_token: token.accessToken });
      const body = await socialJson<{ access_token?: unknown; expires_in?: unknown }>(
        socialFetch, `${base}?${query}`, { method: 'GET', headers: { accept: 'application/json' } }, `${kind} token renewal`);
      const seconds = count(body.expires_in);
      if (typeof body.access_token !== 'string' || !body.access_token || !seconds) throw new Error(`${kind} token renewal returned no token`);
      return { accessToken: body.access_token, expiresAt: Date.now() + seconds * 1000 };
    },
  });
}

/** Create a container, wait for Meta to fetch and process the media, then publish. */
async function publishContainer(input: DeliveryInput, opts: {
  label: string; base: string; account: string; token: string; poll: SocialPollOptions;
  createPath: string; publishPath: string; statusField: 'status_code' | 'status';
  fields: Record<string, string | undefined>; socialFetch: typeof fetch;
}): Promise<{ remoteId: string; url?: string }> {
  const { label, base, account, token, socialFetch } = opts;
  let containerId = getSocialProgress(input)?.containerId;
  if (!containerId) {
    await input.authorize?.();
    const created = await socialJson<{ id?: unknown }>(socialFetch, `${base}/${account}/${opts.createPath}`, form(token, opts.fields), `${label} media container`);
    containerId = requiredId(created.id, `${label} media container`);
    await saveSocialProgress(input, { phase: 'media-uploaded', containerId });
  }
  const id = containerId;
  const state = await pollUntilReady(opts.poll, label, async () => {
    const body = await socialJson<Record<string, unknown>>(
      socialFetch, `${base}/${id}?fields=${opts.statusField === 'status' ? 'status,error_message' : 'status_code,status'}`, get(token), `${label} media status`);
    const value = String(body[opts.statusField] ?? '');
    if (value === 'FINISHED' || value === 'PUBLISHED') return value;
    if (value === 'ERROR' || value === 'EXPIRED') {
      await saveSocialProgress(input, { containerId: undefined });
      const reason = opts.statusField === 'status' ? body.error_message : body.status;
      throw new Error(`${label} could not use the media${typeof reason === 'string' && reason ? `: ${reason.slice(0, 200)}` : ` (${value.toLowerCase()})`}`);
    }
    return undefined;
  });
  // Instagram does not repeat the media id for a container it already published.
  if (state === 'PUBLISHED' && opts.statusField === 'status_code') {
    await saveSocialProgress(input, { phase: 'completed', remoteId: `container:${id}` });
    return { remoteId: `container:${id}` };
  }
  await input.authorize?.();
  const published = await socialJson<{ id?: unknown }>(socialFetch, `${base}/${account}/${opts.publishPath}`, form(token, { creation_id: id }), `${label} publish`);
  const remoteId = requiredId(published.id, `${label} publish`);
  await saveSocialProgress(input, { phase: 'completed', remoteId });
  const url = await permalink(socialFetch, `${base}/${remoteId}?fields=permalink`, token, 'permalink');
  if (url) await saveSocialProgress(input, { url });
  return { remoteId, ...(url ? { url } : {}) };
}

/** The post is already public, so a failed address lookup never fails the delivery. */
async function permalink(socialFetch: typeof fetch, address: string, token: string, field: string): Promise<string | undefined> {
  try {
    return optionalHttpsUrl((await socialJson<Record<string, unknown>>(socialFetch, address, get(token), 'post address'))[field]);
  } catch { return undefined; }
}

function finished(input: DeliveryInput) {
  const prior = getSocialProgress(input);
  return prior?.phase === 'completed' && prior.remoteId
    ? { remoteId: prior.remoteId, ...(prior.url ? { url: prior.url } : {}), transformation: 'provider-managed' as const }
    : undefined;
}

export function createInstagramDeliveryProvider(options: InstagramDeliveryOptions, secret: string | undefined, fetchImpl?: typeof fetch, network?: SocialNetworkOptions): DeliveryProvider {
  validateInstagramDelivery(options);
  const configured = plainToken(secret, 'instagram');
  const direct = options.login !== 'facebook';
  const base = `https://${direct ? 'graph.instagram.com' : 'graph.facebook.com'}/${options.graphVersion ?? GRAPH_VERSION}`;
  const socialFetch = createSocialEgressFetch(fetchImpl, network);
  const token = () => direct ? longLivedToken('instagram', options.userId, configured, socialFetch, network) : Promise.resolve(configured);
  return {
    kind: 'instagram',
    async deliver(input) {
      verifySocialDeliveryInput(input, INSTAGRAM_DELIVERY_FORMATS, 'instagram');
      const done = finished(input);
      if (done) return done;
      const editorial = extractDeliveryEditorial(input);
      const video = input.format.toLowerCase() === 'mp4';
      const media = getSocialProgress(input)?.containerId ? '' : requirePublicMediaUrl(input, 'instagram');
      const out = await publishContainer(input, {
        label: 'instagram', base, account: options.userId, token: await token(), poll: options, createPath: 'media', publishPath: 'media_publish',
        statusField: 'status_code', socialFetch,
        fields: {
          ...(video ? { media_type: 'REELS', video_url: media } : { image_url: media, alt_text: truncateGraphemes(resolveAltText(editorial, input.name), 1000) }),
          caption: composeSocialPostText(editorial, input.name, 2200),
          ...(editorial?.aiGenerated ? { is_ai_generated: 'true' } : {}),
        },
      });
      return { ...out, transformation: 'provider-managed' };
    },
    async readResults(remoteId) {
      if (!ID.test(remoteId)) return null;
      const m = insightValues(await socialJson(socialFetch, `${base}/${remoteId}/insights?metric=views,likes,comments,shares,saved`, get(await token()), 'instagram results'));
      return definedCounts({ views: count(m.views), likes: count(m.likes), comments: count(m.comments), shares: count(m.shares), saves: count(m.saved) });
    },
  };
}

export function createThreadsDeliveryProvider(options: ThreadsDeliveryOptions, secret: string | undefined, fetchImpl?: typeof fetch, network?: SocialNetworkOptions): DeliveryProvider {
  validateThreadsDelivery(options);
  const configured = plainToken(secret, 'threads');
  const base = 'https://graph.threads.com/v1.0';
  const socialFetch = createSocialEgressFetch(fetchImpl, network);
  const token = () => longLivedToken('threads', options.userId, configured, socialFetch, network);
  return {
    kind: 'threads',
    async deliver(input) {
      verifySocialDeliveryInput(input, THREADS_DELIVERY_FORMATS, 'threads');
      const done = finished(input);
      if (done) return done;
      const editorial = extractDeliveryEditorial(input);
      const video = input.format.toLowerCase() === 'mp4';
      const media = getSocialProgress(input)?.containerId ? '' : requirePublicMediaUrl(input, 'threads');
      const out = await publishContainer(input, {
        label: 'threads', base, account: options.userId, token: await token(), poll: options, createPath: 'threads', publishPath: 'threads_publish',
        statusField: 'status', socialFetch,
        fields: {
          media_type: video ? 'VIDEO' : 'IMAGE',
          [video ? 'video_url' : 'image_url']: media,
          text: threadsText(composeSocialPostText(editorial, input.name, 500)),
          alt_text: truncateGraphemes(resolveAltText(editorial, input.name), 1000),
          ...(editorial?.aiGenerated ? { is_made_with_ai: 'true' } : {}),
        },
      });
      return { ...out, transformation: 'provider-managed' };
    },
    async readResults(remoteId) {
      if (!ID.test(remoteId)) return null;
      const m = insightValues(await socialJson(socialFetch, `${base}/${remoteId}/insights?metric=views,likes,replies,reposts,quotes,shares`, get(await token()), 'threads results'));
      return definedCounts({ views: count(m.views), likes: count(m.likes), comments: count(m.replies), shares: sumCounts(m.reposts, m.quotes, m.shares) });
    },
  };
}

/** Threads counts an emoji by its UTF-8 bytes, so text near the limit is trimmed again. */
export function threadsText(text: string): string {
  const size = (value: string) => value.replace(/\p{Extended_Pictographic}/gu, (emoji) => 'x'.repeat(Buffer.byteLength(emoji))).length;
  let limit = 500;
  let out = text;
  while (size(out) > 500 && limit > 0) { limit -= 10; out = truncateGraphemes(text, limit); }
  return out;
}

export function createFacebookDeliveryProvider(options: FacebookDeliveryOptions, secret: string | undefined, fetchImpl?: typeof fetch, network?: SocialNetworkOptions): DeliveryProvider {
  validateFacebookDelivery(options);
  const token = plainToken(secret, 'facebook');
  const version = options.graphVersion ?? GRAPH_VERSION;
  const base = `https://graph.facebook.com/${version}`;
  const socialFetch = createSocialEgressFetch(fetchImpl, network);

  const photo = async (input: DeliveryInput) => {
    const editorial = extractDeliveryEditorial(input);
    let mediaId = getSocialProgress(input)?.mediaId;
    if (!mediaId) {
      const body = new FormData();
      body.append('source', mediaFile(input), deliveryFilename(input.name, input.format));
      body.append('published', 'false');
      body.append('alt_text_custom', truncateGraphemes(resolveAltText(editorial, input.name), 1000));
      await input.authorize?.();
      const uploaded = await socialJson<{ id?: unknown }>(socialFetch, `${base}/${options.pageId}/photos`,
        { method: 'POST', headers: { authorization: `Bearer ${token}`, accept: 'application/json' }, body }, 'facebook photo upload');
      mediaId = requiredId(uploaded.id, 'facebook photo upload');
      await saveSocialProgress(input, { phase: 'media-uploaded', mediaId });
    }
    await input.authorize?.();
    const post = await socialJson<{ id?: unknown }>(socialFetch, `${base}/${options.pageId}/feed`, form(token, {
      message: composeSocialPostText(editorial, input.name, 5000), 'attached_media[0]': JSON.stringify({ media_fbid: mediaId }),
    }), 'facebook post');
    return requiredId(post.id, 'facebook post');
  };

  const video = async (input: DeliveryInput) => {
    const editorial = extractDeliveryEditorial(input);
    await input.authorize?.();
    const created = await socialJson<{ id?: unknown }>(socialFetch, `https://graph-video.facebook.com/${version}/${options.pageId}/videos`, form(token, {
      file_url: requirePublicMediaUrl(input, 'facebook video'),
      description: composeSocialPostText(editorial, input.name, 5000), title: editorial?.title ? truncateGraphemes(editorial.title, 250) : undefined,
    }), 'facebook video');
    const id = requiredId(created.id, 'facebook video');
    await saveSocialProgress(input, { phase: 'media-uploaded', mediaId: id });
    return id;
  };

  const videoState = async (id: string) =>
    (await socialJson<{ status?: Record<string, unknown> }>(socialFetch, `${base}/${id}?fields=status`, get(token), 'facebook video status')).status ?? {};
  const waitForVideo = (input: DeliveryInput, id: string) => pollUntilReady(options, 'facebook', async () => {
    const status = await videoState(id);
    const state = String(status.video_status ?? '');
    const publishing = (status.publishing_phase as { publish_status?: unknown } | undefined)?.publish_status;
    if (state === 'error' || state === 'expired' || state === 'upload_failed' || publishing === 'error') {
      await saveSocialProgress(input, { mediaId: undefined, phase: undefined });
      throw new Error('facebook could not process the video');
    }
    return state === 'ready' || publishing === 'published' ? true : undefined;
  });

  const reel = async (input: DeliveryInput) => {
    const editorial = extractDeliveryEditorial(input);
    await input.authorize?.();
    const started = await socialJson<{ video_id?: unknown }>(socialFetch, `${base}/${options.pageId}/video_reels`, form(token, { upload_phase: 'start' }), 'facebook reel');
    const id = requiredId(started.video_id, 'facebook reel');
    await socialJson(socialFetch, `https://rupload.facebook.com/video-upload/${version}/${id}`, {
      method: 'POST', headers: { authorization: `OAuth ${token}`, offset: '0', file_size: String(input.bytes.byteLength), 'content-type': 'application/octet-stream' },
      body: mediaBody(input),
    }, 'facebook reel upload');
    await input.authorize?.();
    await socialJson(socialFetch, `${base}/${options.pageId}/video_reels`, form(token, {
      video_id: id, upload_phase: 'finish', video_state: 'PUBLISHED', description: composeSocialPostText(editorial, input.name, 2200),
      title: editorial?.title, ...(editorial?.aiGenerated ? { is_ai_generated: 'true' } : {}),
    }), 'facebook reel publish');
    await saveSocialProgress(input, { phase: 'media-uploaded', mediaId: id });
    return id;
  };

  return {
    kind: 'facebook',
    async deliver(input) {
      verifySocialDeliveryInput(input, FACEBOOK_DELIVERY_FORMATS, 'facebook');
      const done = finished(input);
      if (done) return done;
      let remoteId: string;
      if (input.format.toLowerCase() === 'mp4') {
        remoteId = getSocialProgress(input)?.mediaId ?? await (options.videoAs === 'reel' ? reel(input) : video(input));
        await waitForVideo(input, remoteId);
      } else {
        remoteId = await photo(input);
      }
      await saveSocialProgress(input, { phase: 'completed', remoteId });
      const raw = await permalinkPath(socialFetch, `${base}/${remoteId}?fields=permalink_url`, token);
      if (raw) await saveSocialProgress(input, { url: raw });
      return { remoteId, ...(raw ? { url: raw } : {}), transformation: 'provider-managed' };
    },
    async readResults(remoteId) {
      if (!/^\d+(?:_\d+)?$/.test(remoteId)) return null;
      const isPost = remoteId.includes('_');
      const fields = `reactions.limit(0).summary(total_count),comments.limit(0).summary(total_count)${isPost ? ',shares' : ''}`;
      const body = await socialJson<Record<string, { summary?: { total_count?: unknown }; count?: unknown }>>(
        socialFetch, `${base}/${remoteId}?fields=${encodeURIComponent(fields)}`, get(token), 'facebook results');
      return definedCounts({ likes: count(body.reactions?.summary?.total_count), comments: count(body.comments?.summary?.total_count), shares: count(body.shares?.count) });
    },
  };
}

/** Facebook gives a full address for posts and a path for videos. */
async function permalinkPath(socialFetch: typeof fetch, address: string, token: string): Promise<string | undefined> {
  try {
    const { permalink_url: value } = await socialJson<{ permalink_url?: unknown }>(socialFetch, address, get(token), 'post address');
    if (typeof value !== 'string' || !value) return undefined;
    return validateHttpsServiceUrl(value.startsWith('/') ? `https://www.facebook.com${value}` : value, 'post address').toString();
  } catch { return undefined; }
}
