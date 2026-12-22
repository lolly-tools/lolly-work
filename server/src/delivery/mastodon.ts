// SPDX-License-Identifier: MPL-2.0
import { deliveryFilename } from './s3.ts';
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
  truncateGraphemes,
  validateHttpsServiceUrl,
  verifySocialDeliveryInput,
  withoutWarning,
  type SocialNetworkOptions,
} from './social-common.ts';
import type { DeliveryInput, DeliveryProvider } from './types.ts';

export const MASTODON_DELIVERY_FORMATS = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'mp4', 'webm', 'mp3'] as const;
const MASTODON_VISIBILITIES = ['public', 'unlisted', 'private'] as const;
export type MastodonVisibility = (typeof MASTODON_VISIBILITIES)[number];

export interface MastodonDeliveryOptions {
  instanceUrl: string;
  visibility?: MastodonVisibility;
  /** Overrides the limit the server states. */
  maxChars?: number;
  pollAttempts?: number;
  pollDelayMs?: number;
}

export function validateMastodonDelivery(options: MastodonDeliveryOptions, formats?: readonly string[]): void {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('mastodon delivery options must be an object');
  }
  validateHttpsServiceUrl(options.instanceUrl, 'mastodon delivery options.instanceUrl', { noQuery: true });
  if (options.visibility !== undefined && !MASTODON_VISIBILITIES.includes(options.visibility)) {
    throw new Error('mastodon delivery options.visibility must be "public", "unlisted", or "private"');
  }
  if (
    options.maxChars !== undefined
    && (typeof options.maxChars !== 'number' || !Number.isInteger(options.maxChars) || options.maxChars < 1 || options.maxChars > 10_000)
  ) {
    throw new Error('mastodon delivery options.maxChars must be an integer from 1 to 10000');
  }
  checkAllowedSocialFormats(formats, MASTODON_DELIVERY_FORMATS, 'mastodon');
}

function parseMastodonToken(secret: string | undefined): string {
  if (!secret?.trim()) throw new Error('mastodon delivery requires an OAuth access token');
  const trimmed = secret.trim();
  const token = trimmed.toLowerCase().startsWith('bearer:') ? trimmed.slice('bearer:'.length).trim() : trimmed;
  if (!token || /[\r\n]/.test(token)) throw new Error('mastodon delivery token is invalid');
  return token;
}

interface ServerLimits { maxChars: number; altText: number; imageBytes?: number; videoBytes?: number }
const limitsCache = new Map<string, { limits: ServerLimits; until: number }>();

/** Servers that speak this API set their own limits, so ask before posting. */
async function serverLimits(base: string, socialFetch: typeof fetch): Promise<ServerLimits> {
  const hit = limitsCache.get(base);
  if (hit && hit.until > Date.now()) return hit.limits;
  for (const version of ['v2', 'v1']) {
    try {
      const body = await socialJson<{ configuration?: Record<string, Record<string, unknown> | undefined>; max_toot_chars?: unknown }>(
        socialFetch, `${base}/api/${version}/instance`, { method: 'GET', headers: { accept: 'application/json' } }, 'server limits');
      const media = body.configuration?.media_attachments;
      const imageBytes = count(media?.image_size_limit);
      const videoBytes = count(media?.video_size_limit);
      const limits: ServerLimits = {
        maxChars: Math.min(count(body.configuration?.statuses?.max_characters) || count(body.max_toot_chars) || 500, 100_000),
        altText: Math.min(count(media?.description_limit) || 1500, 10_000),
        ...(imageBytes ? { imageBytes } : {}),
        ...(videoBytes ? { videoBytes } : {}),
      };
      limitsCache.set(base, { limits, until: Date.now() + 3600_000 });
      return limits;
    } catch { /* an older server answers only one of the two */ }
  }
  return { maxChars: 500, altText: 1500 };
}

const sleep = (ms: number) => (ms > 0 ? new Promise<void>((resolve) => setTimeout(resolve, ms)) : Promise.resolve());

export function createMastodonDeliveryProvider(
  options: MastodonDeliveryOptions,
  secret: string | undefined,
  fetchImpl?: typeof fetch,
  network?: SocialNetworkOptions,
): DeliveryProvider {
  validateMastodonDelivery(options);
  const token = parseMastodonToken(secret);
  const instanceBase = validateHttpsServiceUrl(
    options.instanceUrl,
    'mastodon delivery options.instanceUrl',
    { noQuery: true },
  ).toString().replace(/\/+$/, '');
  const socialFetch = createSocialEgressFetch(fetchImpl, network);
  const visibility: MastodonVisibility = options.visibility ?? 'public';
  const maxPollAttempts = Math.min(Math.max(options.pollAttempts ?? 5, 1), 15);
  const pollDelayMs = Math.min(Math.max(options.pollDelayMs ?? 150, 0), 5_000);

  return {
    kind: 'mastodon',

    async deliver(input: DeliveryInput) {
      verifySocialDeliveryInput(input, MASTODON_DELIVERY_FORMATS, 'mastodon');

      const prior = getSocialProgress(input);
      let mediaId = prior?.mediaId;
      let statusId = prior?.statusId;
      let statusUrl = prior?.url;

      if (statusId) {
        return {
          remoteId: statusId,
          ...(statusUrl ? { url: statusUrl } : {}),
          transformation: 'provider-managed',
        };
      }

      const editorial = extractDeliveryEditorial(input);
      const limits = await serverLimits(instanceBase, socialFetch);
      const altText = truncateGraphemes(resolveAltText(editorial, input.name), limits.altText);
      const sizeLimit = input.contentType.startsWith('image/') ? limits.imageBytes : limits.videoBytes;
      if (sizeLimit && input.bytes.byteLength > sizeLimit) {
        throw new Error(`this server accepts at most ${Math.floor(sizeLimit / 1_000_000)} MB for this kind of file`);
      }

      if (!mediaId) {
        const filename = deliveryFilename(input.name, input.format);
        const form = new FormData();
        const fileCopy = new Uint8Array(input.bytes.byteLength);
        fileCopy.set(input.bytes);
        form.append('file', new Blob([fileCopy], { type: input.contentType }), filename);
        form.append('description', altText);

        await input.authorize?.();
        const upload = (version: 'v1' | 'v2') => socialFetch(`${instanceBase}/api/${version}/media`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            accept: 'application/json',
          },
          body: form,
        });
        let uploadRes = await upload('v2');
        // Friendica and some smaller servers only have the first version.
        if (uploadRes.status === 404 || uploadRes.status === 405 || uploadRes.status === 501) {
          await uploadRes.body?.cancel().catch(() => {});
          uploadRes = await upload('v1');
        }
        if (uploadRes.status !== 200 && uploadRes.status !== 202) {
          await uploadRes.body?.cancel().catch(() => {});
          throw new Error(`mastodon media upload failed (${uploadRes.status})`);
        }
        const mediaData = await readBoundedJson<{ id?: unknown }>(uploadRes, 'mastodon media upload');
        const createdMediaId = typeof mediaData.id === 'string' && mediaData.id.trim()
          ? mediaData.id.trim()
          : typeof mediaData.id === 'number'
            ? String(mediaData.id)
            : '';
        if (!createdMediaId || !/^[A-Za-z0-9_-]{1,128}$/.test(createdMediaId)) {
          throw new Error('mastodon media upload returned no valid media id');
        }
        mediaId = createdMediaId;
        await saveSocialProgress(input, { phase: 'media-uploaded', mediaId });

        if (uploadRes.status === 202) {
          let ready = false;
          for (let attempt = 0; attempt < maxPollAttempts; attempt++) {
            await sleep(pollDelayMs);
            const pollRes = await socialFetch(`${instanceBase}/api/v1/media/${encodeURIComponent(mediaId)}`, {
              method: 'GET',
              headers: {
                authorization: `Bearer ${token}`,
                accept: 'application/json',
              },
            });
            if (pollRes.status === 206) {
              await pollRes.body?.cancel().catch(() => {});
              continue;
            }
            if (pollRes.status === 200) {
              const polled = await readBoundedJson<{ url?: unknown }>(pollRes, 'mastodon media poll');
              if (polled.url !== null) {
                ready = true;
                break;
              }
              continue;
            }
            await pollRes.body?.cancel().catch(() => {});
            throw new Error(`mastodon media poll failed (${pollRes.status})`);
          }
          if (!ready) {
            throw new Error('mastodon media attachment is still processing; retry delivery shortly');
          }
        }
      }

      const statusText = composeSocialPostText(withoutWarning(editorial), input.name, options.maxChars ?? limits.maxChars);
      const language = resolveLanguage(input);
      await input.authorize?.();
      const postRes = await socialFetch(`${instanceBase}/api/v1/statuses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'idempotency-key': input.deliveryId,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({
          status: statusText,
          media_ids: [mediaId],
          visibility,
          ...(language ? { language } : {}),
          ...(editorial?.contentWarning ? { spoiler_text: editorial.contentWarning, sensitive: true } : {}),
        }),
      });
      if (!postRes.ok) {
        await postRes.body?.cancel().catch(() => {});
        throw new Error(`mastodon status publish failed (${postRes.status})`);
      }
      const postData = await readBoundedJson<{ id?: unknown; url?: unknown; uri?: unknown }>(postRes, 'mastodon status publish');
      const createdStatusId = typeof postData.id === 'string' && postData.id.trim()
        ? postData.id.trim()
        : typeof postData.id === 'number'
          ? String(postData.id)
          : '';
      if (!createdStatusId) {
        throw new Error('mastodon status publish returned no status id');
      }
      statusId = createdStatusId;

      const urlCandidate = typeof postData.url === 'string' && postData.url.trim()
        ? postData.url.trim()
        : typeof postData.uri === 'string' && postData.uri.trim()
          ? postData.uri.trim()
          : undefined;
      if (urlCandidate) {
        try {
          statusUrl = validateHttpsServiceUrl(urlCandidate, 'mastodon status url').toString();
        } catch {
          statusUrl = undefined;
        }
      }

      await saveSocialProgress(input, {
        phase: 'completed',
        remoteId: statusId,
        mediaId,
        statusId,
        ...(statusUrl ? { url: statusUrl } : {}),
      });

      return {
        remoteId: statusId,
        ...(statusUrl ? { url: statusUrl } : {}),
        transformation: 'provider-managed',
      };
    },

    async readResults(remoteId) {
      const status = await socialJson(socialFetch, `${instanceBase}/api/v1/statuses/${encodeURIComponent(remoteId)}`,
        { method: 'GET', headers: { authorization: `Bearer ${token}`, accept: 'application/json' } }, 'mastodon results');
      return definedCounts({
        likes: count(status.favourites_count), comments: count(status.replies_count),
        shares: sumCounts(status.reblogs_count, status.quotes_count),
      });
    },
  };
}
