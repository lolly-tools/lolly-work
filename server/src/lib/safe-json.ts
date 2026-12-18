// SPDX-License-Identifier: MPL-2.0
/**
 * Pre-parse JSON nesting guard and Node runtime security floor for Lolly Work.
 *
 * CVE-2026-143945 (Node 26 < 26.15.1) triggers a V8 use-after-free inside
 * JSON.parse() when rejecting deeply nested malformed JSON documents, leaving
 * process memory corrupted even when JSON.parse() is wrapped in try/catch.
 *
 * Two layers protect every Lolly Work server and worker:
 *   1. Runtime floor (`assertSupportedWorkNode`): refuses Node 26 below 26.15.1
 *      and Node 24 below 24.22.3 (CVE-2026-123864, CVE-2026-111497).
 *   2. Pre-parse nesting cap (`parseBoundedJson`): scans `{` and `[` depth in a
 *      single linear pass outside quoted strings and rejects payloads exceeding
 *      `MAX_JSON_NESTING_DEPTH` before V8's JSON parser is entered.
 */

/** Generous ceiling for REST bodies, WebSocket frames, tokens, and DTCG trees. */
export const MAX_JSON_NESTING_DEPTH = 128;

export const WORK_NODE_FLOOR: Readonly<Record<number, readonly [number, number, number]>> = Object.freeze({
  24: [24, 22, 3],
  26: [26, 15, 1],
});

export const WORK_NODE_ENGINES = '^24.22.3 || >=26.15.1';

export function unsupportedWorkNodeMessage(version: string): string | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const floor = WORK_NODE_FLOOR[major];
  const ok = floor
    ? minor > floor[1] || (minor === floor[1] && patch >= floor[2])
    : major > 26;
  if (ok) return null;
  if (major === 26) {
    return `Node ${major}.${minor}.${patch} is refused: V8 JSON.parse has a use-after-free flaw (CVE-2026-143945). Use Node 26.15.1 or later, or Node 24.22.3 or later.`;
  }
  return `Node ${major}.${minor}.${patch} is refused: older Node releases carry known TLS, HTTP/2 and Brotli flaws (CVE-2026-123864, CVE-2026-111497). Use Node 24.22.3 or later on Node 24, or Node 26.15.1 or later.`;
}

export function assertSupportedWorkNode(version: string = process.versions.node): void {
  const refusal = unsupportedWorkNodeMessage(version);
  if (refusal) {
    throw new Error(refusal);
  }
}

/**
 * Scan JSON container nesting (`{` and `[`) in O(n) without allocating or
 * entering `JSON.parse()`. Throws `SyntaxError` when depth exceeds `maxDepth`.
 */
export function assertJsonNestingDepth(text: string, maxDepth = MAX_JSON_NESTING_DEPTH): void {
  let depth = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (inString) {
      if (code === 0x5c) {
        // Backslash escape inside string literal: skip next UTF-16 code unit.
        i += 1;
      } else if (code === 0x22) {
        inString = false;
      }
      continue;
    }
    if (code === 0x22) {
      inString = true;
    } else if (code === 0x7b || code === 0x5b) {
      depth += 1;
      if (depth > maxDepth) {
        throw new SyntaxError(`JSON nesting depth exceeds maximum (${maxDepth})`);
      }
    } else if (code === 0x7d || code === 0x5d) {
      if (depth > 0) depth -= 1;
    }
  }
}

/** Parse JSON after enforcing `MAX_JSON_NESTING_DEPTH` before `JSON.parse()`. */
export function parseBoundedJson(text: string, maxDepth = MAX_JSON_NESTING_DEPTH): unknown {
  assertJsonNestingDepth(text, maxDepth);
  return JSON.parse(text);
}
