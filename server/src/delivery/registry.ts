// SPDX-License-Identifier: MPL-2.0
import { createS3DeliveryProvider, type S3DeliveryOptions } from './s3.ts';
import { createWebdavDeliveryProvider, type WebdavDeliveryOptions } from './webdav.ts';
import { createHttpsDeliveryProvider, type HttpsDeliveryOptions } from './https.ts';
import { createBrandfolderDeliveryProvider, type BrandfolderDeliveryOptions } from './brandfolder.ts';
import { createCloudinaryDeliveryProvider, type CloudinaryDeliveryOptions } from './cloudinary.ts';
import { createOptimizelyCmpDeliveryProvider, type OptimizelyCmpDeliveryOptions } from './optimizely-cmp.ts';
import { createGitPrDeliveryProvider, type GitPrDeliveryOptions } from './git-pr.ts';
import { createBlueskyDeliveryProvider, type BlueskyDeliveryOptions } from './bluesky.ts';
import { createMastodonDeliveryProvider, type MastodonDeliveryOptions } from './mastodon.ts';
import { createLinkedinDeliveryProvider, type LinkedinDeliveryOptions } from './linkedin.ts';
import { createDiscordDeliveryProvider, type DiscordDeliveryOptions } from './discord.ts';
import { type LemmyDeliveryOptions, type MisskeyDeliveryOptions, type PeertubeDeliveryOptions, createLemmyDeliveryProvider, createMisskeyDeliveryProvider, createPeertubeDeliveryProvider } from './fediverse.ts';
import { type FacebookDeliveryOptions, type InstagramDeliveryOptions, type ThreadsDeliveryOptions, createFacebookDeliveryProvider, createInstagramDeliveryProvider, createThreadsDeliveryProvider } from './meta.ts';
import { type TiktokDeliveryOptions, createTiktokDeliveryProvider } from './tiktok.ts';
import { type YoutubeDeliveryOptions, createYoutubeDeliveryProvider } from './youtube.ts';
import type { SocialNetworkOptions } from './social-common.ts';
import type { ConfigDeliveryDestination, DeliveryProvider } from './types.ts';

export function createDeliveryProvider(
  destination: ConfigDeliveryDestination,
  secret: string | undefined,
  fetchImpl?: typeof fetch,
  network?: SocialNetworkOptions,
): DeliveryProvider {
  const effectiveFetch = fetchImpl ?? fetch;
  switch (destination.kind) {
    case 'brandfolder':
      return createBrandfolderDeliveryProvider(destination.options as unknown as BrandfolderDeliveryOptions, secret, effectiveFetch);
    case 'cloudinary':
      return createCloudinaryDeliveryProvider(destination.options as unknown as CloudinaryDeliveryOptions, secret, effectiveFetch);
    case 'optimizely-cmp':
      return createOptimizelyCmpDeliveryProvider(destination.options as unknown as OptimizelyCmpDeliveryOptions, secret, effectiveFetch);
    case 'git-pr':
      return createGitPrDeliveryProvider(destination.options as unknown as GitPrDeliveryOptions, secret, effectiveFetch);
    case 'bluesky':
      return createBlueskyDeliveryProvider(
        {
          ...(destination.options as unknown as BlueskyDeliveryOptions),
          ...(destination.maxBytes !== undefined ? { maxBytes: destination.maxBytes } : {}),
        },
        secret,
        fetchImpl,
        network,
      );
    case 'mastodon':
      return createMastodonDeliveryProvider(destination.options as unknown as MastodonDeliveryOptions, secret, fetchImpl, network);
    case 'linkedin':
      return createLinkedinDeliveryProvider(destination.options as unknown as LinkedinDeliveryOptions, secret, fetchImpl, network);
    case 'discord':
      return createDiscordDeliveryProvider(destination.options as unknown as DiscordDeliveryOptions, secret, fetchImpl, network);
    case 'facebook':
      return createFacebookDeliveryProvider(destination.options as unknown as FacebookDeliveryOptions, secret, fetchImpl, network);
    case 'instagram':
      return createInstagramDeliveryProvider(destination.options as unknown as InstagramDeliveryOptions, secret, fetchImpl, network);
    case 'threads':
      return createThreadsDeliveryProvider(destination.options as unknown as ThreadsDeliveryOptions, secret, fetchImpl, network);
    case 'tiktok':
      return createTiktokDeliveryProvider(destination.options as unknown as TiktokDeliveryOptions, secret, fetchImpl, network);
    case 'youtube':
      return createYoutubeDeliveryProvider(destination.options as unknown as YoutubeDeliveryOptions, secret, fetchImpl, network);
    case 'peertube':
      return createPeertubeDeliveryProvider(destination.options as unknown as PeertubeDeliveryOptions, secret, fetchImpl, network);
    case 'misskey':
      return createMisskeyDeliveryProvider(destination.options as unknown as MisskeyDeliveryOptions, secret, fetchImpl, network);
    case 'lemmy':
      return createLemmyDeliveryProvider(destination.options as unknown as LemmyDeliveryOptions, secret, fetchImpl, network);
    case 's3':
      return createS3DeliveryProvider(destination.options as unknown as S3DeliveryOptions, secret, effectiveFetch);
    case 'webdav':
      return createWebdavDeliveryProvider(destination.options as unknown as WebdavDeliveryOptions, secret, effectiveFetch);
    case 'https':
      return createHttpsDeliveryProvider(destination.options as unknown as HttpsDeliveryOptions, secret, effectiveFetch);
    default:
      throw new Error(`delivery destination kind not implemented: ${destination.kind}`);
  }
}
