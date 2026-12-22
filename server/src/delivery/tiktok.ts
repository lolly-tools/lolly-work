// SPDX-License-Identifier: MPL-2.0
import {
  checkAllowedSocialFormats, composeSocialPostText, count, createSocialEgressFetch, definedCounts, extractDeliveryEditorial, getSocialProgress,
  jsonCredential, mediaBody, pollUntilReady, requireChoice, requiredId, requireOptions, requirePublicMediaUrl, saveSocialProgress, socialJson,
  validateHttpsServiceUrl, validatePolling, verifySocialDeliveryInput, type SocialNetworkOptions, type SocialPollOptions,
} from './social-common.ts';
import { rotatingToken } from './social-tokens.ts';
import type { DeliveryInput, DeliveryProvider } from './types.ts';

export const TIKTOK_DELIVERY_FORMATS = ['mp4', 'webm', 'jpg', 'jpeg', 'webp'] as const;
const PRIVACY = ['PUBLIC_TO_EVERYONE', 'MUTUAL_FOLLOW_FRIENDS', 'FOLLOWER_OF_CREATOR', 'SELF_ONLY'] as const;
const API = 'https://open.tiktokapis.com/v2';
/** TikTok takes 5 to 64 MB a chunk and lets the last one carry the remainder. */
const CHUNK = 10 * 1024 * 1024;

export interface TiktokDeliveryOptions extends SocialPollOptions {
  openId: string;
  /** An app TikTok has not audited can only post SELF_ONLY, which is the default. */
  privacy?: (typeof PRIVACY)[number];
  allowComments?: boolean;
  allowDuet?: boolean;
  allowStitch?: boolean;
  /** Promotes the account's own business. */
  ownBrand?: boolean;
  /** Paid partnership with another business. */
  paidPartnership?: boolean;
}

export function validateTiktokDelivery(options: TiktokDeliveryOptions, formats?: readonly string[]): void {
  requireOptions(options, 'tiktok');
  if (typeof options.openId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(options.openId)) throw new Error('tiktok delivery options.openId must be the account open_id');
  requireChoice(options.privacy, PRIVACY, 'tiktok delivery options.privacy');
  for (const key of ['allowComments', 'allowDuet', 'allowStitch', 'ownBrand', 'paidPartnership'] as const) {
    if (options[key] !== undefined && typeof options[key] !== 'boolean') throw new Error(`tiktok delivery options.${key} must be true or false`);
  }
  if (options.paidPartnership && (options.privacy ?? 'SELF_ONLY') === 'SELF_ONLY') throw new Error('tiktok does not allow a paid partnership post to be private');
  validatePolling(options, 'tiktok');
  checkAllowedSocialFormats(formats, TIKTOK_DELIVERY_FORMATS, 'tiktok');
}

export function tiktokChunks(size: number): { chunkSize: number; count: number } {
  return size < 2 * CHUNK ? { chunkSize: size, count: 1 } : { chunkSize: CHUNK, count: Math.floor(size / CHUNK) };
}

export function createTiktokDeliveryProvider(options: TiktokDeliveryOptions, secret: string | undefined, fetchImpl?: typeof fetch, network?: SocialNetworkOptions): DeliveryProvider {
  validateTiktokDelivery(options);
  const cred = jsonCredential(secret, 'tiktok', ['clientKey', 'clientSecret', 'refreshToken']);
  const socialFetch = createSocialEgressFetch(fetchImpl, network);
  const privacy = options.privacy ?? 'SELF_ONLY';

  // The replacement token is kept either way: TikTok has already ended the old one.
  let wrongAccount = false;
  const token = async () => {
    const value = await renewedToken();
    if (wrongAccount) throw new Error('the TikTok credential belongs to another account than options.openId');
    return value;
  };
  const renewedToken = () => rotatingToken({
    scope: `delivery:tiktok:${options.openId}`,
    secret: secret!,
    ...(network?.credentials ? { store: network.credentials } : {}),
    initial: { accessToken: '', refreshToken: cred.refreshToken },
    due: (current, now) => !current.accessToken || (current.expiresAt ?? 0) - now < 5 * 60_000,
    usable: () => false,
    refresh: async (current) => {
      const body = await socialJson<Record<string, unknown>>(socialFetch, `${API}/oauth/token/`, {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams({ client_key: cred.clientKey, client_secret: cred.clientSecret, grant_type: 'refresh_token', refresh_token: current.refreshToken ?? cred.refreshToken }).toString(),
      }, 'tiktok token renewal');
      if (typeof body.access_token !== 'string' || !body.access_token || typeof body.refresh_token !== 'string' || !body.refresh_token) {
        throw new Error('tiktok token renewal failed; connect the account again');
      }
      wrongAccount = body.open_id !== options.openId;
      return { accessToken: body.access_token, refreshToken: body.refresh_token, 
        // Expired at once for a wrong account, so every later use checks again.
        expiresAt: wrongAccount ? 0 : Date.now() + (count(body.expires_in) ?? 7200) * 1000 };
    },
  });

  const call = async <T>(path: string, auth: string, body: unknown, label: string): Promise<T> => {
    const out = await socialJson<{ data?: T; error?: { code?: unknown } }>(socialFetch, `${API}${path}`, {
      method: 'POST', headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json; charset=UTF-8', accept: 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }, label);
    const code = out.error?.code;
    if (code !== undefined && code !== 'ok') throw new Error(`${label} was refused (${String(code).slice(0, 80)})`);
    return (out.data ?? {}) as T;
  };

  const send = async (input: DeliveryInput, auth: string): Promise<string> => {
    const creator = await call<Record<string, unknown>>('/post/publish/creator_info/query/', auth, undefined, 'tiktok account check');
    if (!Array.isArray(creator.privacy_level_options) || !creator.privacy_level_options.includes(privacy)) {
      throw new Error(`this TikTok account does not offer ${privacy}; change the destination's privacy option`);
    }
    const editorial = extractDeliveryEditorial(input);
    const ai = editorial?.aiGenerated ? { is_aigc: true } : {};
    const brand = { brand_content_toggle: options.paidPartnership === true, brand_organic_toggle: options.ownBrand === true };
    const disableComment = options.allowComments !== true || creator.comment_disabled === true;
    if (!['mp4', 'webm'].includes(input.format.toLowerCase())) {
      const media = requirePublicMediaUrl(input, 'tiktok photo');
      await input.authorize?.();
      const started = await call<{ publish_id?: unknown }>('/post/publish/content/init/', auth, {
        media_type: 'PHOTO', post_mode: 'DIRECT_POST', ...ai,
        post_info: {
          title: composeSocialPostText({ title: editorial?.title ?? '' }, input.name, 90).slice(0, 90),
          description: composeSocialPostText(editorial, input.name, 4000).slice(0, 4000), privacy_level: privacy, disable_comment: disableComment, ...brand,
        },
        source_info: { source: 'PULL_FROM_URL', photo_images: [media], photo_cover_index: 0 },
      }, 'tiktok photo post');
      return requiredId(started.publish_id, 'tiktok photo post');
    }
    const total = input.bytes.byteLength;
    const plan = tiktokChunks(total);
    await input.authorize?.();
    const started = await call<{ publish_id?: unknown; upload_url?: unknown }>('/post/publish/video/init/', auth, {
      post_info: {
        title: composeSocialPostText(editorial, input.name, 2200).slice(0, 2200), privacy_level: privacy, disable_comment: disableComment,
        disable_duet: options.allowDuet !== true || creator.duet_disabled === true, disable_stitch: options.allowStitch !== true || creator.stitch_disabled === true, ...brand, ...ai,
      },
      source_info: { source: 'FILE_UPLOAD', video_size: total, chunk_size: plan.chunkSize, total_chunk_count: plan.count },
    }, 'tiktok video post');
    const publishId = requiredId(started.publish_id, 'tiktok video post');
    const uploadUrl = validateHttpsServiceUrl(started.upload_url, 'tiktok upload address').toString();
    for (let i = 0; i < plan.count; i++) {
      const start = i * plan.chunkSize;
      const end = i === plan.count - 1 ? total : start + plan.chunkSize;
      const res = await socialFetch(uploadUrl, {
        method: 'PUT', headers: { 'content-type': input.contentType, 'content-range': `bytes ${start}-${end - 1}/${total}` }, body: mediaBody(input, start, end),
      });
      await res.body?.cancel().catch(() => {});
      if (!res.ok) throw new Error(`tiktok video upload failed (${res.status})`);
    }
    return publishId;
  };

  return {
    kind: 'tiktok',
    async deliver(input) {
      verifySocialDeliveryInput(input, TIKTOK_DELIVERY_FORMATS, 'tiktok');
      const prior = getSocialProgress(input);
      if (prior?.phase === 'completed' && prior.remoteId) return { remoteId: prior.remoteId, ...(prior.url ? { url: prior.url } : {}), transformation: 'provider-managed' };
      const auth = await token();
      let publishId = prior?.publishId;
      if (!publishId) {
        publishId = await send(input, auth);
        await saveSocialProgress(input, { phase: 'media-uploaded', publishId });
      }
      const id = publishId;
      const remoteId = await pollUntilReady(options, 'tiktok', async () => {
        const status = await call<Record<string, unknown>>('/post/publish/status/fetch/', auth, { publish_id: id }, 'tiktok post status');
        if (status.status === 'FAILED') {
          await saveSocialProgress(input, { publishId: undefined });
          throw new Error(`tiktok could not publish the post (${String(status.fail_reason ?? 'no reason given').slice(0, 80)})`);
        }
        if (status.status !== 'PUBLISH_COMPLETE') return undefined;
        // The public id is absent for a private post and while TikTok reviews a public one.
        const ids = status.publicaly_available_post_id;
        return Array.isArray(ids) && ids.length ? requiredId(ids[0], 'tiktok post') : `publish:${id}`;
      });
      await saveSocialProgress(input, { phase: 'completed', remoteId });
      return { remoteId, transformation: 'provider-managed' };
    },
    async readResults(delivered) {
      let remoteId = delivered;
      if (delivered.startsWith('publish:')) {
        // A public post gets its id once TikTok has reviewed the post; a private one never does.
        const status = await call<Record<string, unknown>>('/post/publish/status/fetch/', await token(), { publish_id: delivered.slice(8) }, 'tiktok post status');
        const ids = status.publicaly_available_post_id;
        remoteId = Array.isArray(ids) && ids.length ? requiredId(ids[0], 'tiktok post') : '';
      }
      if (!/^\d+$/.test(remoteId)) return null;
      const data = await call<{ videos?: Array<Record<string, unknown>> }>(
        '/video/query/?fields=id,view_count,like_count,comment_count,share_count', await token(), { filters: { video_ids: [remoteId] } }, 'tiktok results');
      const video = data.videos?.[0];
      return video ? definedCounts({ views: count(video.view_count), likes: count(video.like_count), comments: count(video.comment_count), shares: count(video.share_count) }) : null;
    },
  };
}
