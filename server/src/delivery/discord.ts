// SPDX-License-Identifier: MPL-2.0
import { deliveryFilename } from './s3.ts';
import {
  checkAllowedSocialFormats,
  composeSocialPostText,
  createSocialEgressFetch,
  extractDeliveryEditorial,
  getSocialProgress,
  readBoundedJson,
  resolveAltText,
  saveSocialProgress,
  validateHttpsServiceUrl,
  verifySocialDeliveryInput,
  type SocialNetworkOptions,
} from './social-common.ts';
import type { DeliveryInput, DeliveryProvider } from './types.ts';

export const DISCORD_DELIVERY_FORMATS = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'mp4', 'webm', 'pdf'] as const;
const DISCORD_MAX_CHARS = 2000;
const DISCORD_WEBHOOK_HOSTS = new Set(['discord.com', 'discordapp.com']);
const DISCORD_WEBHOOK_PATH = /^\/api\/(?:v\d+\/)?webhooks\/[0-9]{1,32}\/[A-Za-z0-9._-]+$/;

export interface DiscordDeliveryOptions {
  username?: string;
}

export function validateDiscordDelivery(options: DiscordDeliveryOptions, formats?: readonly string[]): void {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('discord delivery options must be an object');
  }
  if (options.username !== undefined) {
    if (
      typeof options.username !== 'string'
      || !options.username.trim()
      || options.username.trim().length > 80
      || /[\u0000-\u001f\u007f]/.test(options.username)
    ) {
      throw new Error('discord delivery options.username must be 1 to 80 printable characters');
    }
  }
  checkAllowedSocialFormats(formats, DISCORD_DELIVERY_FORMATS, 'discord');
}

export function parseDiscordWebhookUrl(secret: string | undefined): URL {
  const parsed = validateHttpsServiceUrl(secret, 'discord delivery webhook credential');
  const host = parsed.hostname.toLowerCase();
  if (!DISCORD_WEBHOOK_HOSTS.has(host) || !DISCORD_WEBHOOK_PATH.test(parsed.pathname)) {
    throw new Error('discord delivery credential must be an official Discord webhook URL (https://discord.com/api/webhooks/<id>/<token>)');
  }
  const waitUrl = new URL(parsed.toString());
  waitUrl.searchParams.set('wait', 'true');
  return waitUrl;
}

export function createDiscordDeliveryProvider(
  options: DiscordDeliveryOptions,
  secret: string | undefined,
  fetchImpl?: typeof fetch,
  network?: SocialNetworkOptions,
): DeliveryProvider {
  validateDiscordDelivery(options);
  const webhookUrl = parseDiscordWebhookUrl(secret);
  const socialFetch = createSocialEgressFetch(fetchImpl, network);
  const username = options.username?.trim();

  return {
    kind: 'discord',

    async deliver(input: DeliveryInput) {
      verifySocialDeliveryInput(input, DISCORD_DELIVERY_FORMATS, 'discord');

      const prior = getSocialProgress(input);
      if (prior?.messageId) {
        return {
          remoteId: prior.messageId,
          transformation: 'provider-managed',
        };
      }

      const editorial = extractDeliveryEditorial(input);
      const content = composeSocialPostText(editorial, input.name, DISCORD_MAX_CHARS);
      const filename = deliveryFilename(input.name, input.format);
      const altText = resolveAltText(editorial, input.name);

      const payloadJson: Record<string, unknown> = {
        content,
        ...(username ? { username } : {}),
        // The webhook may be allowed to call out everyone in a server. Post text never does.
        allowed_mentions: { parse: [] },
        attachments: [
          {
            id: 0,
            filename,
            description: altText,
          },
        ],
      };

      const form = new FormData();
      form.append('payload_json', JSON.stringify(payloadJson));
      const fileCopy = new Uint8Array(input.bytes.byteLength);
      fileCopy.set(input.bytes);
      form.append('files[0]', new Blob([fileCopy], { type: input.contentType }), filename);

      await input.authorize?.();
      const res = await socialFetch(webhookUrl.toString(), {
        method: 'POST',
        headers: { accept: 'application/json' },
        body: form,
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`discord webhook delivery failed (${res.status})`);
      }

      const body = await readBoundedJson<{ id?: unknown }>(res, 'discord webhook delivery');
      const messageId = typeof body.id === 'string' && body.id.trim()
        ? body.id.trim()
        : typeof body.id === 'number'
          ? String(body.id)
          : '';
      if (!messageId || !/^[A-Za-z0-9_-]{1,64}$/.test(messageId)) {
        throw new Error('discord webhook delivery returned no valid message id');
      }

      await saveSocialProgress(input, {
        phase: 'completed',
        remoteId: messageId,
        messageId,
      });

      return {
        remoteId: messageId,
        transformation: 'provider-managed',
      };
    },
  };
}
