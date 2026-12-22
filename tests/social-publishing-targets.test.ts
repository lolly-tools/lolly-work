// SPDX-License-Identifier: MPL-2.0
/**
 * Facebook, Instagram, Threads, TikTok, YouTube, PeerTube, Misskey, Lemmy and
 * LinkedIn video, from each platform's published API. Every reply is a fixture:
 * nothing here talks to a live account.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildApp } from '../server/src/api/app.ts';
import { createMemoryBlobStore } from '../server/src/blobs/memory.ts';
import { parseConfig } from '../server/src/config/instance.ts';
import { destinationDescriptor, destinationVersion } from '../server/src/delivery/destinations.ts';
import { createLinkedinDeliveryProvider, linkedinCommentary } from '../server/src/delivery/linkedin.ts';
import { createMastodonDeliveryProvider } from '../server/src/delivery/mastodon.ts';
import { threadsText } from '../server/src/delivery/meta.ts';
import { createDeliveryProvider } from '../server/src/delivery/registry.ts';
import { createResultCollector, nextResultCheck, type ResultCollector } from '../server/src/delivery/results.ts';
import { DELIVERY_PENDING_LIMIT_MS, dispatchDueDeliveries, type DeliveryScheduler } from '../server/src/delivery/scheduler.ts';
import { DeliveryPendingError, composeSocialPostText, parseWithLongIds, resolveLanguage } from '../server/src/delivery/social-common.ts';
import { computeSliceDigest } from '../server/src/campaigns/slices.ts';
import { rotatingToken } from '../server/src/delivery/social-tokens.ts';
import { tiktokChunks } from '../server/src/delivery/tiktok.ts';
import type { ConfigDeliveryDestination, DeliveryDestinationKind, DeliveryInput, DeliveryProgress, DeliveryRecord } from '../server/src/delivery/types.ts';
import { youtubeDescription } from '../server/src/delivery/youtube.ts';
import { sha256Hex } from '../server/src/lib/crypto.ts';
import { createMemoryStore } from '../server/src/store/memory.ts';

interface Call { method: string; url: string; headers: Headers; body: unknown }
type Reply = Response | object;
/** Answer each call in order and check its method and address. */
function script(steps: Array<[match: string, reply: Reply | ((call: Call) => Reply)]>) {
  const calls: Call[] = [];
  const impl: typeof fetch = async (input, init) => {
    const call: Call = { method: init?.method ?? 'GET', url: String(input), headers: new Headers(init?.headers), body: init?.body };
    calls.push(call);
    const step = steps[calls.length - 1];
    assert.ok(step, `unexpected call ${call.method} ${call.url}`);
    assert.ok(`${call.method} ${call.url}`.startsWith(step[0]), `expected ${step[0]}, got ${call.method} ${call.url}`);
    const reply = typeof step[1] === 'function' ? step[1](call) : step[1];
    return reply instanceof Response ? reply : Response.json(reply);
  };
  return { impl, calls, done: () => assert.equal(calls.length, steps.length, 'every expected call was made') };
}
const fields = (call: Call | undefined) => Object.fromEntries(new URLSearchParams(String(call?.body)));
const json = (call: Call | undefined) => JSON.parse(String(call?.body)) as Record<string, any>;

function input(format: string, contentType: string, extra: { editorial?: Record<string, unknown>; bytes?: Uint8Array; progress?: DeliveryProgress; locale?: string } = {}) {
  const bytes = extra.bytes ?? new Uint8Array(Buffer.from('media-bytes'));
  let progress = extra.progress ?? {};
  let writes = 0;
  const packet = { schema: 'lolly/release-packet-v1', editorial: extra.editorial ?? {}, campaign: { coordinates: { locale: extra.locale ?? 'pt-BR' } } };
  const value: DeliveryInput = {
    deliveryId: 'del_1', bytes, sha256: sha256Hex(bytes), name: 'Launch', format, contentType,
    packet: { bytes: new Uint8Array(), sha256: '', json: packet } as never,
    progress, providerProgress: progress,
    onProgress: async (next: DeliveryProgress) => { progress = next; },
    checkpoint: async (next: DeliveryProgress) => { progress = next; },
    authorize: async () => { writes++; },
    mediaUrl: () => 'https://work.example/api/v1/delivery-media/tok/media.x',
  };
  return { value, progress: () => progress, writes: () => writes };
}
const make = (kind: DeliveryDestinationKind, options: Record<string, unknown>, secret: string, impl: typeof fetch, network?: Parameters<typeof createDeliveryProvider>[3]) =>
  createDeliveryProvider({ id: kind, kind, label: kind, credentialRef: 'X', formats: ['png'], options, enabled: true } as ConfigDeliveryDestination, secret, impl, network);
const POLL = { pollDelayMs: 0, pollAttempts: 2 };

test('Instagram renews its token, publishes a reel from an address and labels AI only when stated', async () => {
  const s = script([
    ['GET https://graph.instagram.com/refresh_access_token', { access_token: 'fresh', expires_in: 5_184_000 }],
    ['POST https://graph.instagram.com/v27.0/17841/media', { id: 'c1' }],
    ['GET https://graph.instagram.com/v27.0/c1?', { status_code: 'IN_PROGRESS' }],
    ['GET https://graph.instagram.com/v27.0/c1?', { status_code: 'FINISHED' }],
    ['POST https://graph.instagram.com/v27.0/17841/media_publish', new Response('{"id":18000000000000001}')],
    ['GET https://graph.instagram.com/v27.0/18000000000000001?', { permalink: 'https://www.instagram.com/reel/abc/' }],
  ]);
  const i = input('mp4', 'video/mp4', { editorial: { postCopy: 'Hello', aiGenerated: true } });
  const out = await make('instagram', { userId: '17841', ...POLL }, 'tok-a', s.impl).deliver(i.value);
  s.done();
  assert.equal(out.remoteId, '18000000000000001', 'a long numeric id keeps every digit');
  assert.equal(out.url, 'https://www.instagram.com/reel/abc/');
  assert.equal(s.calls[1]!.headers.get('authorization'), 'Bearer fresh');
  assert.deepEqual(fields(s.calls[1]), { media_type: 'REELS', video_url: i.value.mediaUrl!(), caption: 'Hello', is_ai_generated: 'true' });
  assert.equal(i.writes(), 2, 'permission is checked before the container and before publishing');

  const again = script([]);
  const repeat = await make('instagram', { userId: '17841' }, 'tok-a', again.impl).deliver(input('mp4', 'video/mp4', { progress: i.progress() }).value);
  assert.equal(repeat.remoteId, out.remoteId, 'a finished delivery is never posted twice');
});

test('a platform that is still processing keeps the container and hands back to the queue', async () => {
  const s = script([
    ['GET https://graph.threads.com/refresh_access_token', new Response('{"error":{"message":"too new"}}', { status: 400 })],
    ['POST https://graph.threads.com/v1.0/55/threads', { id: 'c9' }],
    ['GET https://graph.threads.com/v1.0/c9', { status: 'IN_PROGRESS' }],
    ['GET https://graph.threads.com/v1.0/c9', { status: 'IN_PROGRESS' }],
  ]);
  const i = input('png', 'image/png', { editorial: { postCopy: 'Hi', altText: 'A card' } });
  await assert.rejects(make('threads', { userId: '55', ...POLL }, 'tok-b', s.impl).deliver(i.value), DeliveryPendingError);
  assert.equal(i.progress().containerId, 'c9');
  assert.equal(fields(s.calls[1]).alt_text, 'A card');
  assert.equal(fields(s.calls[1]).is_made_with_ai, undefined);

  const resumed = script([
    ['GET https://graph.threads.com/v1.0/c9', { status: 'FINISHED' }],
    ['POST https://graph.threads.com/v1.0/55/threads_publish', { id: '77' }],
    ['GET https://graph.threads.com/v1.0/77', new Response('no', { status: 500 })],
  ]);
  const out = await make('threads', { userId: '55', ...POLL }, 'tok-b', resumed.impl).deliver(input('png', 'image/png', { progress: i.progress() }).value);
  resumed.done();
  assert.deepEqual([out.remoteId, out.url], ['77', undefined], 'a failed address lookup does not fail a published post');
});

test('a container the platform refused is dropped, and its reason carries no address or token', async () => {
  const s = script([['GET https://graph.facebook.com/v27.0/c1', { status_code: 'ERROR', status: 'Error: unsupported ratio' }]]);
  const i = input('jpg', 'image/jpeg', { progress: { containerId: 'c1' } });
  await assert.rejects(make('instagram', { userId: '1', login: 'facebook', ...POLL }, 't', s.impl).deliver(i.value), /unsupported ratio/);
  assert.equal(i.progress().containerId, undefined);
  const bad = script([['POST https://graph.facebook.com/v27.0/1/media', new Response(JSON.stringify({ error: { message: `Cannot fetch https://work.example/x?k=1 ${'a'.repeat(60)}` } }), { status: 400 })]]);
  await assert.rejects(make('instagram', { userId: '1', login: 'facebook' }, 't', bad.impl).deliver(input('jpg', 'image/jpeg').value),
    (error: Error) => /\(400\): Cannot fetch \[address\] \[removed\]/.test(error.message));
});

test('Facebook publishes a photo with alt text, a video and a reel', async () => {
  const photo = script([
    ['POST https://graph.facebook.com/v27.0/9/photos', { id: '11' }],
    ['POST https://graph.facebook.com/v27.0/9/feed', { id: '9_12' }],
    ['GET https://graph.facebook.com/v27.0/9_12?fields=permalink_url', { permalink_url: 'https://www.facebook.com/9/posts/12' }],
  ]);
  const out = await make('facebook', { pageId: '9' }, 't', photo.impl).deliver(input('png', 'image/png', { editorial: { postCopy: 'Post', altText: 'Alt' } }).value);
  photo.done();
  const upload = photo.calls[0]!.body as FormData;
  assert.deepEqual([upload.get('published'), upload.get('alt_text_custom')], ['false', 'Alt']);
  assert.deepEqual(fields(photo.calls[1]), { message: 'Post', 'attached_media[0]': '{"media_fbid":"11"}' });
  assert.equal(out.url, 'https://www.facebook.com/9/posts/12');

  const video = script([
    ['POST https://graph-video.facebook.com/v27.0/9/videos', { id: '31' }],
    ['GET https://graph.facebook.com/v27.0/31?fields=status', { status: { video_status: 'ready' } }],
    ['GET https://graph.facebook.com/v27.0/31?fields=permalink_url', { permalink_url: '/9/videos/31/' }],
  ]);
  assert.equal((await make('facebook', { pageId: '9', ...POLL }, 't', video.impl).deliver(input('mp4', 'video/mp4').value)).url, 'https://www.facebook.com/9/videos/31/');

  const reel = script([
    ['POST https://graph.facebook.com/v27.0/9/video_reels', { video_id: '41' }],
    ['POST https://rupload.facebook.com/video-upload/v27.0/41', { success: true }],
    ['POST https://graph.facebook.com/v27.0/9/video_reels', { success: true }],
    ['GET https://graph.facebook.com/v27.0/41?fields=status', { status: { video_status: 'ready' } }],
    ['GET https://graph.facebook.com/v27.0/41?fields=permalink_url', {}],
  ]);
  await make('facebook', { pageId: '9', videoAs: 'reel', ...POLL }, 't', reel.impl).deliver(input('mp4', 'video/mp4', { editorial: { aiGenerated: true } }).value);
  reel.done();
  assert.equal(reel.calls[1]!.headers.get('file_size'), '11');
  assert.equal(fields(reel.calls[2]).is_ai_generated, 'true');
});

test('TikTok keeps each new refresh token, stays private by default and reports a refusal', async () => {
  let saved: string | undefined;
  const credentials = { load: async () => saved, save: async (value: string) => { saved = value; } };
  const secret = JSON.stringify({ clientKey: 'k', clientSecret: 's', refreshToken: 'r1' });
  const token = (n: number) => ({ open_id: 'o', access_token: `a${n}`, refresh_token: `r${n + 1}`, expires_in: 0 });
  const creator = { data: { privacy_level_options: ['SELF_ONLY'], duet_disabled: true }, error: { code: 'ok' } };
  const s = script([
    ['POST https://open.tiktokapis.com/v2/oauth/token/', token(1)],
    ['POST https://open.tiktokapis.com/v2/post/publish/creator_info/query/', creator],
    ['POST https://open.tiktokapis.com/v2/post/publish/video/init/', { data: { publish_id: 'v_pub~1.x', upload_url: 'https://open-upload.tiktokapis.com/video/?id=1' }, error: { code: 'ok' } }],
    ['PUT https://open-upload.tiktokapis.com/video/', new Response(null, { status: 201 })],
    ['POST https://open.tiktokapis.com/v2/post/publish/status/fetch/', new Response('{"data":{"status":"PUBLISH_COMPLETE","publicaly_available_post_id":[7412345678901234567]},"error":{"code":"ok"}}')],
  ]);
  const provider = make('tiktok', { openId: 'o', ...POLL }, secret, s.impl, { credentials });
  const out = await provider.deliver(input('mp4', 'video/mp4', { editorial: { postCopy: 'Clip' } }).value);
  s.done();
  assert.equal(fields(s.calls[0]).refresh_token, 'r1');
  assert.equal(JSON.parse(saved!).refreshToken, 'r2', 'the replacement is stored before the token is used');
  assert.deepEqual(json(s.calls[2]).post_info, { title: 'Clip', privacy_level: 'SELF_ONLY', disable_comment: true, disable_duet: true, disable_stitch: true, brand_content_toggle: false, brand_organic_toggle: false });
  assert.equal(s.calls[3]!.headers.get('content-range'), 'bytes 0-10/11');
  assert.equal(out.remoteId, '7412345678901234567');

  const next = script([
    ['POST https://open.tiktokapis.com/v2/oauth/token/', token(2)],
    ['POST https://open.tiktokapis.com/v2/post/publish/creator_info/query/', creator],
  ]);
  await assert.rejects(make('tiktok', { openId: 'o', privacy: 'PUBLIC_TO_EVERYONE' }, secret, next.impl, { credentials }).deliver(input('mp4', 'video/mp4').value), /does not offer PUBLIC_TO_EVERYONE/);
  assert.equal(fields(next.calls[0]).refresh_token, 'r2', 'the stored token is used, not the configured one');

  const other = script([['POST https://open.tiktokapis.com/v2/oauth/token/', { ...token(3), open_id: 'someone-else' }]]);
  await assert.rejects(make('tiktok', { openId: 'o', ...POLL }, secret, other.impl, { credentials }).deliver(input('mp4', 'video/mp4').value), /another account/);
  assert.equal(JSON.parse(saved!).refreshToken, 'r4', 'the replacement is kept even for the wrong account');

  const reviewed = script([
    ['POST https://open.tiktokapis.com/v2/oauth/token/', token(4)],
    ['POST https://open.tiktokapis.com/v2/post/publish/status/fetch/', new Response('{"data":{"publicaly_available_post_id":[7412345678901234567]},"error":{"code":"ok"}}')],
    ['POST https://open.tiktokapis.com/v2/oauth/token/', token(5)],
    ['POST https://open.tiktokapis.com/v2/video/query/', { data: { videos: [{ view_count: 9 }] }, error: { code: 'ok' } }],
  ]);
  assert.deepEqual(await make('tiktok', { openId: 'o' }, secret, reviewed.impl, { credentials }).readResults!('publish:v_pub~1.x'), { views: 9 });

  const MiB = 1024 * 1024;
  assert.deepEqual(tiktokChunks(3 * MiB), { chunkSize: 3 * MiB, count: 1 });
  assert.deepEqual(tiktokChunks(64 * MiB), { chunkSize: 10 * MiB, count: 6 });
});

test('YouTube resumes an interrupted upload and never sends a stray address the token', async () => {
  const oauth = JSON.stringify({ clientId: 'c', clientSecret: 's', refreshToken: 'yt' });
  const bytes = new Uint8Array(9 * 1024 * 1024).fill(7);
  const s = script([
    ['POST https://oauth2.googleapis.com/token', { access_token: 'g', expires_in: 3600 }],
    ['GET https://youtube.googleapis.com/youtube/v3/channels', { items: [{ id: `UC${'a'.repeat(22)}` }] }],
    ['POST https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable', new Response(null, { status: 200, headers: { location: 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=1' } })],
    ['PUT https://www.googleapis.com/upload', new Response(null, { status: 503 })],
    ['PUT https://www.googleapis.com/upload', (call) => { assert.equal(call.headers.get('content-range'), `bytes */${bytes.length}`); return new Response(null, { status: 308, headers: { range: 'bytes=0-262143' } }); }],
    ['PUT https://www.googleapis.com/upload', (call) => { assert.match(call.headers.get('content-range')!, /^bytes 262144-/); return new Response(null, { status: 308, headers: { range: 'bytes=0-8650751' } }); }],
    ['PUT https://www.googleapis.com/upload', { id: 'dQw4' }],
  ]);
  const options = { channelId: `UC${'a'.repeat(22)}`, madeForKids: false };
  const out = await make('youtube', options, oauth, s.impl).deliver(input('mp4', 'video/mp4', { bytes, editorial: { title: 'A <b> title', aiGenerated: true, hashtags: ['#one'] } }).value);
  s.done();
  assert.equal(out.url, 'https://www.youtube.com/watch?v=dQw4');
  assert.deepEqual(json(s.calls[2]).status, { privacyStatus: 'public', selfDeclaredMadeForKids: false, containsSyntheticMedia: true });
  assert.equal(json(s.calls[2]).snippet.title, 'A b title');
  assert.equal(json(s.calls[2]).snippet.defaultLanguage, 'pt');

  const mine = ['GET https://youtube.googleapis.com/youtube/v3/channels', { items: [{ id: options.channelId }] }] as const;
  const wrong = script([['GET https://youtube.googleapis.com/youtube/v3/channels', { items: [{ id: `UC${'b'.repeat(22)}` }] }]]);
  await assert.rejects(make('youtube', options, oauth, wrong.impl).deliver(input('mp4', 'video/mp4').value), /another channel/);
  const stuckReply = () => new Response(null, { status: 308, headers: { range: 'bytes=0-4' } });
  const stuck = script([[...mine], ['POST https://www.googleapis.com/upload', new Response(null, { status: 200, headers: { location: 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=2' } })],
    ...Array.from({ length: 5 }, () => ['PUT https://www.googleapis.com/upload', stuckReply()] as [string, Response])]);
  await assert.rejects(make('youtube', options, oauth, stuck.impl).deliver(input('mp4', 'video/mp4').value), /did not finish/);
  const stray = script([[...mine], ['POST https://www.googleapis.com/upload', new Response(null, { status: 200, headers: { location: 'https://googleapis.com.evil.example/x' } })]]);
  await assert.rejects(make('youtube', options, oauth, stray.impl).deliver(input('mp4', 'video/mp4').value), /not a Google address/);
  assert.ok(Buffer.byteLength(youtubeDescription('é'.repeat(5000))) <= 5000);
});

test('PeerTube, Misskey and Lemmy publish through their own APIs', async () => {
  const signIn = JSON.stringify({ username: 'u', password: 'p' });
  const tube = script([
    ['GET https://tube.example/api/v1/oauth-clients/local', { client_id: 'a', client_secret: 'b' }],
    ['POST https://tube.example/api/v1/users/token', { access_token: 't', expires_in: 86400 }],
    ['GET https://tube.example/api/v1/config', { serverVersion: '9.0.1' }],
    ['POST https://tube.example/api/v1/videos/upload', { video: { id: 1, uuid: 'uu-1' } }],
    ['GET https://tube.example/api/v1/videos/uu-1', { views: 5, likes: 0, comments: 2 }],
  ]);
  const peertube = make('peertube', { instanceUrl: 'https://tube.example', channelId: 3 }, signIn, tube.impl);
  const video = await peertube.deliver(input('mp4', 'video/mp4', { editorial: { title: 'V', aiGenerated: true, contentWarning: 'Flashing', hashtags: ['#a', '#open'] } }).value);
  const form = tube.calls[3]!.body as FormData;
  assert.deepEqual([form.get('name'), form.get('privacy'), form.get('aiUsage'), form.get('nsfw'), form.getAll('tags[]')], ['V..', '1', '3', 'true', ['open']]);
  assert.equal(video.url, 'https://tube.example/videos/watch/uu-1');
  assert.deepEqual(await peertube.readResults!('uu-1'), { views: 5, likes: 0, comments: 2 });
  tube.done();

  const note = script([
    ['POST https://mk.example/api/drive/files/create', { id: 'f1' }],
    ['POST https://mk.example/api/meta', { maxNoteTextLength: 10 }],
    ['POST https://mk.example/api/notes/create', { createdNote: { id: 'n1' } }],
    ['POST https://mk.example/api/notes/show', { reactions: { '👍': 2, ':ok:': 3 }, renoteCount: 1, repliesCount: 0 }],
  ]);
  const misskey = make('misskey', { instanceUrl: 'https://mk.example/' }, 'tok', note.impl);
  assert.equal((await misskey.deliver(input('png', 'image/png', { editorial: { postCopy: 'A long note body', contentWarning: 'Food' } }).value)).url, 'https://mk.example/notes/n1');
  assert.deepEqual([...(note.calls[0]!.body as FormData).keys()].at(-1), 'file', 'the token goes before the file');
  assert.equal(json(note.calls[2]).cw, 'Food');
  assert.ok([...json(note.calls[2]).text].length <= 10, 'the server states its own limit');
  assert.deepEqual(await misskey.readResults!('n1'), { likes: 5, comments: 0, shares: 1 });

  const link = script([
    ['POST https://lemmy.example/api/v3/user/login', { jwt: 'j' }],
    ['GET https://lemmy.example/api/v3/community?name=design%40other.example', { community_view: { community: { id: 4 } } }],
    ['POST https://lemmy.example/pictrs/image', { files: [{ file: 'x.png' }] }],
    ['POST https://lemmy.example/api/v3/post', { post_view: { post: { id: 88 } } }],
  ]);
  const lemmy = make('lemmy', { instanceUrl: 'https://lemmy.example', community: 'design@other.example' }, signIn, link.impl);
  assert.equal((await lemmy.deliver(input('png', 'image/png').value)).url, 'https://lemmy.example/post/88');
  assert.deepEqual(json(link.calls[3]), { name: 'Launch', community_id: 4, url: 'https://lemmy.example/pictrs/image/x.png', alt_text: 'Launch' });
});

test('Mastodon servers: stated limits, the older upload route, language and content warning', async () => {
  const s = script([
    ['GET https://small.example/api/v2/instance', new Response('', { status: 404 })],
    ['GET https://small.example/api/v1/instance', { configuration: { statuses: { max_characters: 12 }, media_attachments: { image_size_limit: 100 } } }],
    ['POST https://small.example/api/v2/media', new Response('', { status: 404 })],
    ['POST https://small.example/api/v1/media', { id: 5 }],
    ['POST https://small.example/api/v1/statuses', { id: '6', url: 'https://small.example/@a/6' }],
    ['GET https://small.example/api/v1/statuses/6', { favourites_count: 3, replies_count: 1, reblogs_count: 2 }],
  ]);
  const provider = createMastodonDeliveryProvider({ instanceUrl: 'https://small.example' }, 't', s.impl);
  await provider.deliver(input('png', 'image/png', { editorial: { postCopy: 'Longer than twelve', contentWarning: 'Food' } }).value);
  const body = json(s.calls[4]);
  assert.ok([...body.status].length <= 12);
  assert.deepEqual([body.language, body.spoiler_text, body.sensitive], ['pt', 'Food', true]);
  assert.deepEqual(await provider.readResults!('6'), { likes: 3, comments: 1, shares: 2 });
  await assert.rejects(provider.deliver(input('png', 'image/png', { bytes: new Uint8Array(200) }).value), /accepts at most/);
});

test('LinkedIn uploads a video in the parts it asks for and escapes reserved characters', async () => {
  const s = script([
    ['POST https://api.linkedin.com/rest/videos?action=initializeUpload', { value: { video: 'urn:li:video:1', uploadToken: '', uploadInstructions: [
      { firstByte: 0, lastByte: 5, uploadUrl: 'https://www.linkedin.com/dms/1' }, { firstByte: 6, lastByte: 10, uploadUrl: 'https://www.linkedin.com/dms/2' }] } }],
    ['PUT https://www.linkedin.com/dms/1', (call) => { assert.equal(call.headers.get('authorization'), null); assert.equal((call.body as Buffer).length, 6); return new Response(null, { headers: { etag: 'e1' } }); }],
    ['PUT https://www.linkedin.com/dms/2', new Response(null, { headers: { etag: 'e2' } })],
    ['POST https://api.linkedin.com/rest/videos?action=finalizeUpload', new Response(null)],
    ['GET https://api.linkedin.com/rest/videos/urn%3Ali%3Avideo%3A1', { status: 'AVAILABLE' }],
    ['POST https://api.linkedin.com/rest/posts', new Response(null, { status: 201, headers: { 'x-restli-id': 'urn:li:ugcPost:3' } })],
    ['GET https://api.linkedin.com/rest/organizationalEntityShareStatistics?q=organizationalEntity&organizationalEntity=urn%3Ali%3Aorganization%3A7&ugcPosts=List(urn%3Ali%3AugcPost%3A3)', { elements: [] }],
  ]);
  const provider = createLinkedinDeliveryProvider({ authorUrn: 'urn:li:organization:7' }, 't', s.impl);
  await provider.deliver(input('mp4', 'video/mp4', { editorial: { postCopy: 'New (2026) #open_source' } }).value);
  assert.deepEqual(json(s.calls[3]).finalizeUploadRequest.uploadedPartIds, ['e1', 'e2']);
  assert.equal(json(s.calls[5]).commentary, 'New \\(2026\\) {hashtag|\\#|open\\_source}');
  assert.deepEqual(await provider.readResults!('urn:li:ugcPost:3'), { views: 0, likes: 0, comments: 0, shares: 0, clicks: 0 });
  s.done();
  assert.equal(linkedinCommentary('C# and a#b'), 'C\\# and a\\#b');
});

test('small rules: warnings, long ids, locale, Threads length, config checks and visibility', () => {
  assert.equal(composeSocialPostText({ postCopy: 'Hi', contentWarning: 'Food' }, 'x', 100), 'Content warning: Food\n\nHi');
  assert.deepEqual(parseWithLongIds('{"a":[7412345678901234567],"b":12}', 'x'), { a: ['7412345678901234567'], b: 12 });
  assert.equal(resolveLanguage(input('png', 'image/png', { locale: 'zh-Hant-TW' }).value), 'zh');
  assert.equal(resolveLanguage(input('png', 'image/png', { locale: 'global' }).value), undefined);
  assert.ok([...threadsText('🚀'.repeat(400))].length <= 125);
  const config = (kind: string, options: Record<string, unknown>, formats = ['mp4']) => () => parseConfig(JSON.stringify({
    instance: { name: 'T', baseUrl: 'https://work.example' }, dev: { enabled: true }, delivery: { destinations: [{ id: 'd', kind, label: 'D', credentialRef: 'X', formats, options }] } }));
  assert.throws(config('instagram', { userId: '1' }, ['png']), /instagram/);
  assert.throws(config('youtube', { channelId: `UC${'a'.repeat(22)}` }), /madeForKids/);
  assert.throws(config('tiktok', { openId: 'o', paidPartnership: true }), /private/);
  assert.throws(config('peertube', { instanceUrl: 'http://tube.example', channelId: 1 }), /HTTPS/);
  assert.doesNotThrow(config('facebook', { pageId: '1' }));
  const visibility = (kind: string, options: object) => destinationDescriptor({ id: 'd', kind, label: 'D', credentialRef: 'X', formats: ['mp4'], options } as never, 1).visibility;
  assert.deepEqual([visibility('tiktok', {}), visibility('tiktok', { privacy: 'PUBLIC_TO_EVERYONE' }), visibility('youtube', {}), visibility('peertube', { privacy: 'internal' }), visibility('misskey', {})],
    ['private', 'public', 'public', 'private', 'public']);
});

const destination: ConfigDeliveryDestination = { id: 'social', kind: 'mastodon', label: 'Social', credentialRef: 'X', enabled: true, formats: ['png'], options: { instanceUrl: 'https://m.example' } } as never;
const record = (extra: Partial<DeliveryRecord> = {}): DeliveryRecord => ({
  id: 'del_a', principal: 'user:a', destinationId: 'social', destinationVersion: destinationVersion(destination), name: 'n', format: 'png', contentType: 'image/png',
  size: 3, sha256: sha256Hex('abc'), requestHash: 'h', sourceRef: 'blob/a', state: 'delivered', attempt: 1, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
  deliveredAt: '2026-12-01T00:00:00.000Z', remoteId: 'r1', ...extra,
});

test('results are read on schedule, keep the last totals through a failure and stop after thirty days', async () => {
  const store = createMemoryStore();
  await store.putDelivery(record());
  await store.putDelivery(record({ id: 'del_moved', destinationVersion: 'older' }));
  let now = new Date('2026-12-01T00:10:00.000Z');
  let fail = false;
  const reads: string[] = [];
  const collector = createResultCollector({
    store, destinations: new Map([[destination.id, destination]]), now: () => now,
    providerFor: () => ({ kind: 'mastodon', deliver: async () => { throw new Error('unused'); }, readResults: async (id) => { reads.push(id); if (fail) throw new Error('down'); return { likes: 4 }; } }),
  });
  assert.equal((await collector.sweep()).checked, 0, 'too early');
  now = new Date('2026-12-01T01:00:00.000Z');
  assert.deepEqual(await collector.sweep(), { checked: 2, failed: 0 });
  assert.deepEqual(reads, ['r1'], 'an id is never looked up on a changed destination');
  assert.equal((await collector.sweep()).checked, 0);
  now = new Date('2026-12-01T02:00:00.000Z');
  fail = true;
  assert.equal((await collector.sweep()).failed, 1);
  const [kept] = await store.listDeliveryResults(['del_a']);
  assert.deepEqual([kept!.counts, kept!.checkedAt, kept!.failures], [{ likes: 4 }, '2026-12-01T01:00:00.000Z', 1]);
  now = new Date('2027-01-05T00:00:00.000Z');
  assert.equal((await collector.sweep()).checked, 0);
  const at = Date.parse('2026-12-03T00:00:00.000Z');
  assert.equal(nextResultCheck('2026-12-01T00:00:00.000Z', at, 0), '2026-12-03T06:00:00.000Z');
});

test('a waiting delivery is not visited again for thirty seconds', async () => {
  const store = createMemoryStore();
  await store.putDelivery(record({ id: 'del_wait', state: 'queued', updatedAt: '2026-12-01T00:00:00.000Z', deliverNotBefore: undefined, createdAt: '2026-11-30T00:00:00.000Z', providerProgress: { pendingSince: '2026-12-01T00:00:00.000Z' } }));
  const visit = async (now: string) => (await dispatchDueDeliveries({ store, runDelivery: async (d) => d, now: () => new Date(now) })).checked;
  assert.deepEqual([await visit('2026-12-01T00:00:10.000Z'), await visit('2026-12-01T00:00:31.000Z')], [0, 1]);
});

const servers: Server[] = [];
let pack = '';
before(async () => {
  pack = await mkdtemp(join(tmpdir(), 'lw-targets-'));
  for (const dir of ['tools', 'assets']) {
    await mkdir(join(pack, 'catalog', dir), { recursive: true });
    await writeFile(join(pack, 'catalog', dir, 'index.json'), JSON.stringify({ version: 1, [dir]: [] }));
  }
});
after(async () => { for (const server of servers) server.close(); await rm(pack, { recursive: true, force: true }); });

test('in the app: Instagram fetches the bytes from a signed address that closes when the delivery ends', async () => {
  const store = createMemoryStore();
  const blobs = createMemoryBlobStore();
  const user = await store.upsertUserBySub({ sub: 's', email: 'a@example.invalid', groups: [], role: 'admin' });
  const bytes = Buffer.from('jpeg-bytes');
  await blobs.put('blob/a', bytes, 'image/jpeg');
  let local = '';
  let status = 'IN_PROGRESS';
  const fetched: Array<[number, string]> = [];
  const mediaPaths: string[] = [];
  const read = async (path: string) => { const res = await fetch(local + path); fetched.push([res.status, res.status === 200 ? await res.text() : '']); return res; };
  const impl: typeof fetch = async (target, init) => {
    const url = String(target);
    if (url.endsWith('/media')) {
      const media = new URL(new URLSearchParams(String(init?.body)).get('image_url')!);
      mediaPaths.push(media.pathname);
      const res = await read(media.pathname);
      assert.equal(res.headers.get('content-type'), 'image/jpeg');
      assert.match(res.headers.get('cache-control')!, /no-store/);
      return Response.json({ id: 'c1' });
    }
    if (url.includes('/c1?')) return Response.json({ status_code: status });
    if (url.endsWith('/media_publish')) return Response.json({ id: '900' });
    if (url.includes('/insights')) return Response.json({ data: [{ name: 'views', values: [{ value: 40 }] }, { name: 'likes', total_value: { value: 2 } }] });
    return Response.json({ permalink: 'https://www.instagram.com/p/x/' });
  };
  const config = parseConfig(JSON.stringify({
    instance: { name: 'T', baseUrl: 'https://work.example', pack },
    dev: { enabled: true },
    delivery: { destinations: [{ id: 'ig', kind: 'instagram', label: 'IG', credentialRef: 'X', enabled: true, formats: ['jpg'], options: { userId: '1', login: 'facebook', pollDelayMs: 0, pollAttempts: 1 } }] },
  }));
  let now = new Date('2026-12-01T00:00:00.000Z');
  let scheduler: DeliveryScheduler | undefined;
  let collector: ResultCollector | undefined;
  const app = buildApp({ config, store, blobs, secrets: { session: 'session-secret', link: 'link-secret' }, fetchImpl: impl, destinationSecrets: new Map([['ig', 'tok']]),
    now: () => now, backgroundPollMs: 0, onDeliveryScheduler: (s) => { scheduler = s; }, onResultCollector: (c) => { collector = c; } });
  const server = createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  local = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const dest = config.delivery.destinations[0]!;
  const { deliveredAt: _a, remoteId: _b, ...base } = record({ id: 'del_ig', principal: `user:${user.id}`, destinationId: 'ig', destinationVersion: destinationVersion(dest), format: 'jpg',
    contentType: 'image/jpeg', size: bytes.length, sha256: sha256Hex(new Uint8Array(bytes)), state: 'queued', attempt: 0 });
  await store.putDelivery(base);

  await scheduler!.tick();
  const waiting = await store.findDelivery('del_ig');
  assert.deepEqual([waiting?.state, waiting?.error, waiting?.providerProgress?.containerId], ['queued', undefined, 'c1']);
  assert.deepEqual(fetched, [[200, 'jpeg-bytes']]);
  assert.ok(!Buffer.from(mediaPaths[0]!.split('/')[4]!, 'base64url').toString().includes(user.id), 'the address does not name the person');
  await read(mediaPaths[0]!.replace(/.\/media\.jpg$/, 'A/media.jpg').replace(/^(.*)$/, '$1x'));
  assert.equal(fetched[1]![0], 404);

  now = new Date('2026-12-01T00:01:00.000Z');
  status = 'FINISHED';
  await scheduler!.tick();
  const done = await store.findDelivery('del_ig');
  assert.deepEqual([done?.state, done?.remoteId, done?.url], ['delivered', '900', 'https://www.instagram.com/p/x/']);
  await read(mediaPaths[0]!);
  assert.equal(fetched[2]![0], 404, 'closed after delivery');

  now = new Date('2026-12-01T00:20:00.000Z');
  await collector!.sweep();
  assert.deepEqual((await store.listDeliveryResults(['del_ig']))[0]?.counts, { views: 40, likes: 2 });

  status = 'IN_PROGRESS';
  await store.putDelivery({ ...base, id: 'del_slow', createdAt: now.toISOString(), updatedAt: now.toISOString() });
  await scheduler!.tick();
  now = new Date(now.getTime() + DELIVERY_PENDING_LIMIT_MS + 1000);
  await scheduler!.tick();
  assert.equal((await store.findDelivery('del_slow'))?.state, 'failed', 'waiting has an end');
});

test('a replaced token survives a store that is down, and a slow read cannot undo newer totals', async () => {
  let down = true;
  let saved: string | undefined;
  const store = { load: async () => saved, save: async (value: string) => { if (down) throw new Error('down'); saved = value; } };
  const used: string[] = [];
  const next = () => rotatingToken({ scope: 'delivery:test', secret: 's', store, initial: { accessToken: '', refreshToken: 'r1' },
    due: (token) => !token.accessToken, usable: () => false, refresh: async (token) => { used.push(token.refreshToken!); return { accessToken: 'a2', refreshToken: 'r2' }; } });
  assert.equal(await next(), 'a2');
  assert.equal(saved, undefined);
  down = false;
  assert.equal(await next(), 'a2');
  assert.equal(JSON.parse(saved!).refreshToken, 'r2', 'saved on the next use');
  assert.deepEqual(used, ['r1']);
  const cell = { cellKey: 'c', dependencyHash: 'd', editorial: { postCopy: 'x' } };
  const digest = (editorial: object) => computeSliceDigest([{ ...cell, editorial: { ...cell.editorial, ...editorial } }] as unknown as Parameters<typeof computeSliceDigest>[0]);
  assert.equal(new Set([digest({}), digest({ aiGenerated: true }), digest({ contentWarning: 'w' })]).size, 3, 'an approval covers the warning and the AI label');
});
