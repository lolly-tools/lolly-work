// SPDX-License-Identifier: MPL-2.0
import { isIP } from 'node:net';
import { readBlobBody } from '../blobs/types.ts';
import {
  createProviderFetch,
  ProviderEgressError,
  providerDestination,
  type ProviderNetworkPolicy,
  type ProviderResolver,
} from '../catalog/providers/egress.ts';
import { checkedDamInput } from './dam-write.ts';
import type { DeliveryDestinationKind, DeliveryInput, DeliveryProgress } from './types.ts';

export const MAX_SOCIAL_RESPONSE_BYTES = 64 * 1024;

/** Durable home for a credential the platform replaces when it is used. */
export interface DeliveryCredentialStore {
  load(): Promise<string | undefined>;
  save(value: string): Promise<void>;
}

export interface SocialNetworkOptions {
  policy?: ProviderNetworkPolicy;
  resolver?: ProviderResolver;
  credentials?: DeliveryCredentialStore;
}

export const SOCIAL_DELIVERY_KINDS: ReadonlySet<DeliveryDestinationKind> = new Set([
  'bluesky', 'mastodon', 'linkedin', 'discord', 'facebook', 'instagram', 'threads',
  'tiktok', 'youtube', 'peertube', 'misskey', 'lemmy',
]);

/** The platform accepted the media and is still working on it. The delivery goes
 *  back in the queue and carries on from its checkpoint. */
export class DeliveryPendingError extends Error {
  constructor(message: string) { super(message); this.name = 'DeliveryPendingError'; }
}

export interface SocialEditorial {
  title?: string;
  postCopy?: string;
  altText?: string;
  ctaLabel?: string;
  utmUrl?: string;
  hashtags?: string[];
  firstComment?: string;
  channel?: string;
  /** Stated by the maker. Sent as the platform's own AI label. */
  aiGenerated?: boolean;
  contentWarning?: string;
}

const DEFAULT_SOCIAL_EGRESS_POLICY: ProviderNetworkPolicy = Object.freeze({
  allowedPrivateOrigins: [],
  redirectOrigins: [],
  maxBytes: 128 * 1024 * 1024,
});

const graphemeSegmenter = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  : null;

export function splitGraphemes(text: string): string[] {
  if (!text) return [];
  if (graphemeSegmenter) {
    return [...graphemeSegmenter.segment(text)].map((seg) => seg.segment);
  }
  return Array.from(text);
}

export function countGraphemes(text: string): number {
  return splitGraphemes(text).length;
}

export function truncateGraphemes(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  const units = splitGraphemes(text);
  if (units.length <= maxChars) return text;
  if (maxChars === 1) return units[0] ?? '';
  return `${units.slice(0, maxChars - 1).join('').trimEnd()}…`;
}

export function normalizeHashtags(hashtags: readonly unknown[] | undefined): string[] {
  if (!Array.isArray(hashtags) || !hashtags.length) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of hashtags) {
    if (typeof raw !== 'string') continue;
    for (const token of raw.split(/[\s,]+/)) {
      const bare = token.trim().replace(/^#+/, '').replace(/[^\p{L}\p{N}_-]/gu, '');
      if (!bare) continue;
      const key = bare.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(`#${bare}`);
    }
  }
  return out;
}

function copyMentionsTag(copy: string, tag: string): boolean {
  if (!copy) return false;
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[\\s([{"'])${escaped}(?![\\p{L}\\p{N}_-])`, 'iu').test(copy);
}

export function extractDeliveryEditorial(input: Pick<DeliveryInput, 'packet'>): SocialEditorial | undefined {
  const rawPacket = input.packet as { json?: Record<string, unknown>; editorial?: unknown } | undefined;
  const candidate = rawPacket?.json?.editorial ?? rawPacket?.editorial;
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return undefined;
  const obj = candidate as Record<string, unknown>;
  const str = (key: string) => (typeof obj[key] === 'string' && obj[key].trim() ? obj[key].trim() : undefined);
  const hashtags = Array.isArray(obj.hashtags)
    ? obj.hashtags.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : undefined;
  return {
    ...(str('title') ? { title: str('title') } : {}),
    ...(str('postCopy') ? { postCopy: str('postCopy') } : {}),
    ...(str('altText') ? { altText: str('altText') } : {}),
    ...(str('ctaLabel') ? { ctaLabel: str('ctaLabel') } : {}),
    ...(str('utmUrl') ? { utmUrl: str('utmUrl') } : {}),
    ...(hashtags?.length ? { hashtags } : {}),
    ...(str('firstComment') ? { firstComment: str('firstComment') } : {}),
    ...(str('channel') ? { channel: str('channel') } : {}),
    ...(obj.aiGenerated === true ? { aiGenerated: true } : {}),
    ...(str('contentWarning') ? { contentWarning: str('contentWarning') } : {}),
  };
}

export function resolveAltText(editorial: SocialEditorial | undefined, fallbackName: string): string {
  return editorial?.altText?.trim() || editorial?.title?.trim() || fallbackName;
}

/** Post text within a limit. A content warning leads the text, so platforms with
 *  a field of their own pass the editorial through `withoutWarning` first. */
export function composeSocialPostText(
  editorial: SocialEditorial | undefined,
  fallbackName: string,
  maxChars: number,
): string {
  const warning = editorial?.contentWarning?.trim();
  if (!warning) return composeText(editorial, fallbackName, maxChars);
  const lead = `Content warning: ${truncateGraphemes(warning, 100)}\n\n`;
  return truncateGraphemes(lead + composeText(editorial, fallbackName, Math.max(1, maxChars - countGraphemes(lead))), maxChars);
}

export function withoutWarning(editorial: SocialEditorial | undefined): SocialEditorial | undefined {
  if (!editorial?.contentWarning) return editorial;
  const { contentWarning: _shownInItsOwnField, ...rest } = editorial;
  return rest;
}

function composeText(
  editorial: SocialEditorial | undefined,
  fallbackName: string,
  maxChars: number,
): string {
  const fallback = editorial?.title?.trim() || fallbackName;
  if (!editorial) return truncateGraphemes(fallback, maxChars);

  const copy = (editorial.postCopy ?? '').trim();
  const utmUrl = (editorial.utmUrl ?? '').trim();
  const ctaLabel = (editorial.ctaLabel ?? '').trim();
  const urlLine = utmUrl && !copy.includes(utmUrl)
    ? (ctaLabel && !copy.includes(ctaLabel) ? `${ctaLabel}: ${utmUrl}` : utmUrl)
    : '';
  const tags = normalizeHashtags(editorial.hashtags).filter((tag) => !copyMentionsTag(copy, tag));

  if (!copy && !urlLine && tags.length === 0) {
    return truncateGraphemes(fallback, maxChars);
  }

  let keptTags = [...tags];
  const assemble = (body: string, tagList: readonly string[]): string => {
    const tail = [urlLine, tagList.join(' ')].filter(Boolean).join('\n');
    if (body && tail) return `${body}\n\n${tail}`;
    return body || tail;
  };

  const initial = assemble(copy, keptTags);
  if (countGraphemes(initial) <= maxChars) return initial;

  while (keptTags.length > 0 && countGraphemes(assemble(copy, keptTags)) > maxChars) {
    const withoutCopy = assemble('', keptTags);
    if (!copy && countGraphemes(withoutCopy) <= maxChars) return withoutCopy;
    if (copy && countGraphemes(withoutCopy) + 6 <= maxChars) break;
    keptTags = keptTags.slice(0, -1);
  }

  const tail = [urlLine, keptTags.join(' ')].filter(Boolean).join('\n');
  if (copy && tail) {
    const budgetForCopy = maxChars - countGraphemes(tail) - 2;
    if (budgetForCopy >= 4) {
      return `${truncateGraphemes(copy, budgetForCopy)}\n\n${tail}`;
    }
  }
  return truncateGraphemes(assemble(copy, keptTags), maxChars);
}

export function validateHttpsServiceUrl(raw: unknown, label: string, opts?: { noQuery?: boolean }): URL {
  if (typeof raw !== 'string' || !raw.trim() || /[\s\\\u0000-\u001f\u007f]/.test(raw)) {
    throw new Error(`${label} must be an HTTPS URL`);
  }
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error(`${label} must be an HTTPS URL`);
  }
  if (
    parsed.protocol !== 'https:'
    || parsed.username
    || parsed.password
    || parsed.hash
    || parsed.port === '0'
    || /[*%]/.test(parsed.hostname)
  ) {
    throw new Error(`${label} must be an HTTPS URL without credentials or a fragment`);
  }
  if (opts?.noQuery && parsed.search) {
    throw new Error(`${label} must not include query parameters`);
  }
  return parsed;
}

export function checkAllowedSocialFormats(
  formats: readonly string[] | undefined,
  allowed: readonly string[],
  kindLabel: string,
): void {
  if (!formats) return;
  for (const fmt of formats) {
    if (!allowed.includes(fmt.toLowerCase())) {
      throw new Error(`${kindLabel} delivery format "${fmt}" is not supported (allowed: ${allowed.join(', ')})`);
    }
  }
}

export function verifySocialDeliveryInput(
  input: DeliveryInput,
  allowedFormats: readonly string[],
  kindLabel: string,
  maxBytes?: number,
): void {
  checkedDamInput(input);
  const fmt = input.format.toLowerCase();
  if (!allowedFormats.includes(fmt)) {
    throw new Error(`${kindLabel} delivery does not support format "${fmt}"`);
  }
  if (maxBytes !== undefined && input.bytes.byteLength > maxBytes) {
    throw new Error(`${kindLabel} delivery payload (${input.bytes.byteLength} bytes) exceeds ${maxBytes} byte ceiling`);
  }
}

function isLocalhostName(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.$/, '');
  return lower === 'localhost' || lower.endsWith('.localhost');
}

export function createSocialEgressFetch(
  fetchImpl?: typeof fetch,
  network?: SocialNetworkOptions,
): typeof fetch {
  const policy: ProviderNetworkPolicy = network?.policy ?? DEFAULT_SOCIAL_EGRESS_POLICY;
  const useProviderFetch = !fetchImpl || fetchImpl === globalThis.fetch || Boolean(network?.policy || network?.resolver);
  const baseFetch = useProviderFetch
    ? createProviderFetch(policy, fetchImpl === globalThis.fetch ? undefined : fetchImpl, network?.resolver)
    : fetchImpl!;

  return async (input, init) => {
    const rawUrl = input instanceof URL ? input.toString() : typeof input === 'string' ? input : input.url;
    const parsed = validateHttpsServiceUrl(rawUrl, 'social delivery target URL');
    const bareHost = parsed.hostname.replace(/^\[|\]$/g, '');
    if (!policy.allowedPrivateOrigins.includes(parsed.origin)) {
      if (isLocalhostName(bareHost)) {
        throw new ProviderEgressError('address');
      }
      if (isIP(bareHost)) {
        await providerDestination(parsed.toString(), policy);
      }
    }
    const res = await baseFetch(parsed.toString(), {
      ...init,
      redirect: 'error',
      signal: init?.signal ?? AbortSignal.timeout(30_000),
    });
    // YouTube answers 308 with no location to say how much of an upload it holds.
    if ([301, 302, 303, 307].includes(res.status) || (res.status === 308 && res.headers.has('location'))) {
      await res.body?.cancel().catch(() => {});
      throw new ProviderEgressError('redirect');
    }
    return res;
  };
}

export async function readBoundedResponseText(
  res: Response,
  label: string,
  maxBytes = MAX_SOCIAL_RESPONSE_BYTES,
): Promise<string> {
  const declaredLen = Number(res.headers.get('content-length'));
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`${label} response exceeds ${maxBytes} bytes`);
  }
  if (!res.body) return '';
  let buf: Buffer;
  try {
    buf = await readBlobBody(res.body, maxBytes);
  } catch {
    await res.body?.cancel().catch(() => {});
    throw new Error(`${label} response exceeds ${maxBytes} bytes`);
  }
  return buf.toString('utf8');
}

export async function readBoundedJson<T = Record<string, unknown>>(
  res: Response,
  label: string,
  maxBytes = MAX_SOCIAL_RESPONSE_BYTES,
): Promise<T> {
  const text = await readBoundedResponseText(res, label, maxBytes);
  if (!text.trim()) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`${label} returned invalid JSON`);
  }
}

export function getSocialProgress(input: DeliveryInput): DeliveryProgress | undefined {
  return input.progress ?? input.providerProgress;
}

export async function saveSocialProgress(
  input: DeliveryInput,
  patch: Partial<DeliveryProgress>,
): Promise<DeliveryProgress> {
  const current = getSocialProgress(input);
  const next: DeliveryProgress = { ...(current ?? {}), ...patch };
  input.progress = next;
  input.providerProgress = next;
  if (input.checkpoint) await input.checkpoint(next);
  if (input.onProgress && input.onProgress !== input.checkpoint) {
    await input.onProgress(next);
  }
  return next;
}

/** Two or three letter language of the campaign cell, for servers that filter by language. */
export function resolveLanguage(input: DeliveryInput): string | undefined {
  const campaign = input.packet?.json?.campaign as { coordinates?: { locale?: unknown } } | undefined;
  const locale = campaign?.coordinates?.locale;
  if (typeof locale !== 'string') return undefined;
  return /^([a-z]{2,3})(?:[-_][A-Za-z0-9]+)*$/i.exec(locale.trim())?.[1]?.toLowerCase();
}

export function plainToken(secret: string | undefined, label: string): string {
  const trimmed = secret?.trim() ?? '';
  const token = /^bearer:/i.test(trimmed) ? trimmed.slice('bearer:'.length).trim() : trimmed;
  if (!token || /\s/.test(token)) throw new Error(`${label} delivery needs an access token`);
  return token;
}

/** Parse a JSON credential and require the named string fields. */
export function jsonCredential<K extends string>(secret: string | undefined, label: string, fields: readonly K[]): Record<K, string> {
  let parsed: unknown;
  try { parsed = JSON.parse(secret ?? ''); } catch { parsed = undefined; }
  const out = {} as Record<K, string>;
  for (const field of fields) {
    const value = (parsed as Record<string, unknown> | undefined)?.[field];
    if (typeof value !== 'string' || !value.trim()) {
      throw new Error(`${label} delivery credential must be JSON with ${fields.join(', ')}`);
    }
    out[field] = value;
  }
  return out;
}

/** Large ids arrive as bare JSON numbers from some platforms and would lose digits. */
export function parseWithLongIds<T>(text: string, label: string): T {
  try {
    return JSON.parse(text.replace(/"(?:[^"\\]|\\.)*"|([:[,]\s*)(\d{16,})(?=\s*[,\]}])/g, (all, lead?: string, digits?: string) => digits ? `${lead}"${digits}"` : all)) as T;
  } catch {
    throw new Error(`${label} returned invalid JSON`);
  }
}

/** The platform's own reason, short and without addresses, which can carry tokens. */
function platformReason(text: string): string {
  let body: Record<string, unknown>;
  try { body = JSON.parse(text) as Record<string, unknown>; } catch { return ''; }
  const error = body.error;
  const nested = error && typeof error === 'object' ? error as Record<string, unknown> : undefined;
  const reason = [nested?.error_user_msg, nested?.message, body.detail, body.message, typeof error === 'string' ? error : undefined]
    .find((value): value is string => typeof value === 'string' && value.trim().length > 0);
  if (!reason) return '';
  const clean = reason.replace(/https?:\/\/\S+/g, '[address]').replace(/[A-Za-z0-9_.-]{40,}/g, '[removed]').replace(/\s+/g, ' ').trim();
  return `: ${clean.slice(0, 200)}`;
}

export async function socialJson<T = Record<string, unknown>>(
  socialFetch: typeof fetch, url: string, init: RequestInit, label: string,
): Promise<T> {
  const res = await socialFetch(url, init);
  const text = await readBoundedResponseText(res, label);
  if (!res.ok) throw new Error(`${label} failed (${res.status})${platformReason(text)}`);
  if (!text.trim()) return {} as T;
  return parseWithLongIds<T>(text, label);
}

export function requiredId(value: unknown, label: string): string {
  const id = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
  if (!/^[A-Za-z0-9_:.~-]{1,256}$/.test(id)) throw new Error(`${label} returned no id`);
  return id;
}

export function optionalHttpsUrl(value: unknown): string | undefined {
  try { return validateHttpsServiceUrl(value, 'post address').toString(); } catch { return undefined; }
}

export function count(value: unknown): number | undefined {
  const n = typeof value === 'string' && value.trim() ? Number(value) : value;
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

/** Sum the counts a platform reported; undefined when it reported none of them. */
export function sumCounts(...values: unknown[]): number | undefined {
  const known = values.map(count).filter((n): n is number => n !== undefined);
  return known.length ? known.reduce((a, b) => a + b, 0) : undefined;
}

export function definedCounts<T extends object>(counts: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(counts).filter(([, value]) => value !== undefined)) as never;
}

export interface SocialPollOptions { pollAttempts?: number; pollDelayMs?: number }

export function validatePolling(options: SocialPollOptions, label: string): void {
  for (const [key, min, max] of [['pollAttempts', 1, 15], ['pollDelayMs', 0, 5_000]] as const) {
    const value = options[key];
    if (value !== undefined && (!Number.isInteger(value) || value < min || value > max)) {
      throw new Error(`${label} delivery options.${key} must be a whole number from ${min} to ${max}`);
    }
  }
}

/** Ask a few times, then hand back to the queue. */
export async function pollUntilReady<T>(
  options: SocialPollOptions, label: string, check: () => Promise<T | undefined>,
): Promise<T> {
  const attempts = options.pollAttempts ?? 5;
  const delay = options.pollDelayMs ?? 1_500;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const done = await check();
    if (done !== undefined) return done;
    if (attempt < attempts - 1 && delay) await new Promise<void>((resolve) => setTimeout(resolve, delay));
  }
  throw new DeliveryPendingError(`${label} is still processing the media`);
}

export function mediaBody(input: DeliveryInput, start = 0, end = input.bytes.byteLength): Buffer {
  return Buffer.from(input.bytes.buffer, input.bytes.byteOffset + start, end - start);
}

export function mediaFile(input: DeliveryInput): Blob {
  return new Blob([new Uint8Array(input.bytes)], { type: input.contentType });
}

export function requireOptions(options: unknown, label: string): void {
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error(`${label} delivery options must be an object`);
}

export function requireChoice(value: unknown, choices: readonly string[], label: string): void {
  if (value !== undefined && !choices.includes(value as string)) throw new Error(`${label} must be one of ${choices.join(', ')}`);
}

export function requirePublicMediaUrl(input: DeliveryInput, label: string): string {
  if (!input.mediaUrl) throw new Error(`${label} fetches media from an address, and this instance cannot provide one`);
  return input.mediaUrl();
}
