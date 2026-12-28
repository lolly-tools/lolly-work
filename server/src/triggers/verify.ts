// SPDX-License-Identifier: MPL-2.0
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { sha256Hex } from '../lib/crypto.ts';

export const DEFAULT_REPLAY_WINDOW_SEC = 300;
export const MIN_REPLAY_WINDOW_SEC = 10;
export const MAX_REPLAY_WINDOW_SEC = 3600;

export type TriggerVerifyResult =
  | {
      ok: true;
      timestampMs: number;
      /** What the receiver records once each. A request is new only when none was seen before. */
      nonces: string[];
      expiresAt: string;
    }
  | {
      ok: false;
      code: 'TRIGGER_MISSING_HEADERS' | 'TRIGGER_TIMESTAMP_EXPIRED' | 'TRIGGER_SIGNATURE_INVALID';
      message: string;
    };

function singleHeader(headers: IncomingHttpHeaders, name: string): string | null {
  const val = headers[name];
  if (typeof val === 'string') return val.trim();
  if (Array.isArray(val) && val.length === 1 && typeof val[0] === 'string') return val[0].trim();
  return null;
}

export function signTriggerPayload(secret: string, timestamp: string | number, rawBody: Uint8Array | string): string {
  const bodyBuf = typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : Buffer.from(rawBody);
  const mac = createHmac('sha256', secret)
    .update(Buffer.from(`${String(timestamp)}.`, 'utf8'))
    .update(bodyBuf)
    .digest('hex');
  return `v1=${mac}`;
}

export function verifyTriggerRequest(params: {
  headers: IncomingHttpHeaders;
  rawBody: Buffer;
  secret: string;
  replayWindowSec?: number;
  nowMs?: number;
}): TriggerVerifyResult {
  const tsHeader = singleHeader(params.headers, 'x-lolly-timestamp');
  const sigHeader = singleHeader(params.headers, 'x-lolly-signature');
  if (!tsHeader || !sigHeader) {
    return {
      ok: false,
      code: 'TRIGGER_MISSING_HEADERS',
      message: 'x-lolly-timestamp and x-lolly-signature headers are required',
    };
  }

  if (!/^\d{9,16}$/.test(tsHeader)) {
    return {
      ok: false,
      code: 'TRIGGER_TIMESTAMP_EXPIRED',
      message: 'x-lolly-timestamp must be a Unix epoch timestamp',
    };
  }
  const tsRaw = Number(tsHeader);
  if (!Number.isSafeInteger(tsRaw) || tsRaw <= 0) {
    return {
      ok: false,
      code: 'TRIGGER_TIMESTAMP_EXPIRED',
      message: 'x-lolly-timestamp is out of range',
    };
  }
  const timestampMs = tsRaw >= 100_000_000_000 ? tsRaw : tsRaw * 1000;
  const nowMs = params.nowMs ?? Date.now();
  const windowSec = params.replayWindowSec ?? DEFAULT_REPLAY_WINDOW_SEC;
  if (Math.abs(nowMs - timestampMs) > windowSec * 1000) {
    return {
      ok: false,
      code: 'TRIGGER_TIMESTAMP_EXPIRED',
      message: `x-lolly-timestamp is outside the ${windowSec}s replay window`,
    };
  }

  const sigMatch = /^(?:v1=|sha256=)?([0-9a-f]{64})$/i.exec(sigHeader);
  if (!sigMatch) {
    return {
      ok: false,
      code: 'TRIGGER_SIGNATURE_INVALID',
      message: 'x-lolly-signature format is invalid',
    };
  }
  const providedSig = Buffer.from(sigMatch[1]!.toLowerCase(), 'hex');
  const expectedSig = createHmac('sha256', params.secret)
    .update(Buffer.from(`${tsHeader}.`, 'utf8'))
    .update(params.rawBody)
    .digest();

  if (providedSig.length !== expectedSig.length || !timingSafeEqual(providedSig, expectedSig)) {
    return {
      ok: false,
      code: 'TRIGGER_SIGNATURE_INVALID',
      message: 'webhook HMAC signature verification failed',
    };
  }

  const explicitNonce = singleHeader(params.headers, 'x-lolly-nonce');
  if (explicitNonce !== null && (!explicitNonce || explicitNonce.length > 200 || /[\s\u0000-\u001f\u007f]/.test(explicitNonce))) {
    return {
      ok: false,
      code: 'TRIGGER_SIGNATURE_INVALID',
      message: 'x-lolly-nonce header is malformed',
    };
  }
  const payloadDigest = sha256Hex(Buffer.concat([Buffer.from(`${tsHeader}.`, 'utf8'), params.rawBody]));
  // The signature covers the time and the body, not the nonce header, so whoever
  // repeats a captured request can change the header. The signed message is always
  // recorded, and a sender's own nonce as well.
  const nonces = [`msg:${payloadDigest}`, ...(explicitNonce ? [`hdr:${explicitNonce}`] : [])];
  const expiresAt = new Date(Math.max(nowMs, timestampMs) + windowSec * 1000 + 60_000).toISOString();

  return {
    ok: true,
    timestampMs,
    nonces,
    expiresAt,
  };
}
