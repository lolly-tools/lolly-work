// SPDX-License-Identifier: MPL-2.0
/**
 * Access tokens for platforms that replace a credential when it is used.
 * TikTok ends the old refresh token at once; Instagram and Threads issue a new
 * 60 day token. The newest value is kept through the credential store, so a
 * restart does not fall back to one that has stopped working.
 */
import { sha256Hex } from '../lib/crypto.ts';
import type { DeliveryCredentialStore } from './social-common.ts';

export interface RotatingToken {
  accessToken: string;
  /** Epoch milliseconds. Absent when the platform has not said. */
  expiresAt?: number;
  refreshToken?: string;
  /** Epoch milliseconds of the last refresh attempt. */
  triedAt?: number;
}

const running = new Map<string, Promise<RotatingToken>>();
const memory = new Map<string, RotatingToken>();
/** Tokens the store has not accepted yet. The platform already ended the ones before them. */
const unsaved = new Set<string>();

export async function rotatingToken(opts: {
  /** Destination scope plus the configured secret, so replacing the secret starts again. */
  scope: string;
  secret: string;
  store?: DeliveryCredentialStore;
  initial: RotatingToken;
  /** True when the current value should be exchanged now. */
  due(token: RotatingToken, now: number): boolean;
  refresh(token: RotatingToken): Promise<RotatingToken>;
  /** A failed refresh may fall back to a token that still works. */
  usable(token: RotatingToken, now: number): boolean;
  now?: () => number;
}): Promise<string> {
  const now = opts.now ?? Date.now;
  const key = `${opts.scope}:${sha256Hex(opts.secret).slice(0, 16)}`;
  const load = async (): Promise<RotatingToken> => {
    const held = unsaved.has(key) ? memory.get(key) : undefined;
    if (held) { await save(held); return held; }
    const saved = await opts.store?.load();
    if (saved) return JSON.parse(saved) as RotatingToken;
    return memory.get(key) ?? opts.initial;
  };
  const save = async (token: RotatingToken) => {
    memory.set(key, token);
    if (!opts.store) return;
    unsaved.add(key);
    // Tried again on the next use when the store stays unavailable.
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await new Promise((resolve) => setTimeout(resolve, 200 * attempt));
      try { await opts.store.save(JSON.stringify(token)); unsaved.delete(key); return; } catch { /* kept in memory */ }
    }
  };
  const inFlight = running.get(key);
  if (inFlight) return (await inFlight).accessToken;
  const work = (async () => {
    const current = await load();
    if (!opts.due(current, now())) return current;
    try {
      const next = { ...await opts.refresh(current), triedAt: now() };
      await save(next);
      return next;
    } catch (error) {
      // Another replica may have used the same token first and saved the new one.
      const latest = await load();
      if (latest.accessToken && latest.accessToken !== current.accessToken && !opts.due(latest, now())) return latest;
      if (!opts.usable(current, now())) throw error;
      const kept = { ...current, triedAt: now() };
      await save(kept);
      return kept;
    }
  })();
  running.set(key, work);
  try { return (await work).accessToken; } finally { running.delete(key); }
}
