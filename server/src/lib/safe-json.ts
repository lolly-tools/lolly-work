// SPDX-License-Identifier: MPL-2.0
/**
 * Pre-parse JSON safety guard and Node runtime security floor for Lolly Work.
 *
 * CVE-2026-143945 (Node 26 < 26.15.1) triggers a V8 use-after-free inside
 * JSON.parse() when rejecting deeply nested *malformed* JSON documents, leaving
 * process memory corrupted even when JSON.parse() is wrapped in try/catch.
 *
 * Two layers protect every Lolly Work server and worker:
 *   1. Runtime floor (`assertSupportedWorkNode`): refuses Node 26 below 26.15.1
 *      and Node 24 below 24.24.0 (CVE-2026-143941, CVE-2026-143942,
 *      CVE-2026-143943, CVE-2026-143948, CVE-2026-123864, CVE-2026-111497).
 *   2. Pre-parse verifier (`parseBoundedJson`): scans `{` and `[` depth in a
 *      fast pass. Shallow payloads (<= `FAST_JSON_DEPTH`) go straight to V8;
 *      deep payloads (> `FAST_JSON_DEPTH`, up to `MAX_JSON_NESTING_DEPTH`) run
 *      an iterative RFC 8259 syntax check so any malformed deep document is
 *      rejected in pure JavaScript before V8's JSON.parse() is ever entered,
 *      while valid deep structures still reach route-level domain validators.
 */

/** Fast-path threshold below which V8's continuation stack is never deep. */
export const FAST_JSON_DEPTH = 128;

/** Hard iterative container nesting ceiling (above domain validators like intents 50k). */
export const MAX_JSON_NESTING_DEPTH = 65_536;

export const WORK_NODE_FLOOR: Readonly<Record<number, readonly [number, number, number]>> = Object.freeze({
  24: [24, 24, 0],
  26: [26, 15, 1],
});

export const WORK_NODE_ENGINES = '^24.24.0 || >=26.15.1';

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
    return `Node ${major}.${minor}.${patch} is refused: V8 JSON.parse has a use-after-free flaw (CVE-2026-143945). Use Node 26.15.1 or later, or Node 24.24.0 or later.`;
  }
  return `Node ${major}.${minor}.${patch} is refused: older Node releases carry known TLS, HTTP/2, crypto and Brotli flaws (CVE-2026-143941, CVE-2026-143942, CVE-2026-143943, CVE-2026-143948, CVE-2026-123864, CVE-2026-111497). Use Node 24.24.0 or later on Node 24, or Node 26.15.1 or later.`;
}

export function assertSupportedWorkNode(version: string = process.versions.node): void {
  const refusal = unsupportedWorkNodeMessage(version);
  if (refusal) {
    throw new Error(refusal);
  }
}

function isWs(c: number): boolean {
  return c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d;
}

function isHex(c: number): boolean {
  return (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66);
}

function scanStringEnd(text: string, startQuote: number): number {
  const len = text.length;
  let i = startQuote + 1;
  while (i < len) {
    const c = text.charCodeAt(i);
    if (c === 0x22) return i + 1;
    if (c < 0x20) throw new SyntaxError('Unescaped control character in JSON string');
    if (c === 0x5c) {
      i += 1;
      if (i >= len) throw new SyntaxError('Unterminated escape in JSON string');
      const e = text.charCodeAt(i);
      if (e === 0x75) {
        if (i + 4 >= len || !isHex(text.charCodeAt(i + 1)) || !isHex(text.charCodeAt(i + 2))
          || !isHex(text.charCodeAt(i + 3)) || !isHex(text.charCodeAt(i + 4))) {
          throw new SyntaxError('Invalid unicode escape in JSON string');
        }
        i += 5;
        continue;
      }
      if (e !== 0x22 && e !== 0x5c && e !== 0x2f && e !== 0x62 && e !== 0x66 && e !== 0x6e && e !== 0x72 && e !== 0x74) {
        throw new SyntaxError('Invalid escape sequence in JSON string');
      }
    }
    i += 1;
  }
  throw new SyntaxError('Unterminated JSON string');
}

function scanNumberEnd(text: string, start: number): number {
  const len = text.length;
  let i = start;
  if (text.charCodeAt(i) === 0x2d) i += 1;
  if (i >= len) throw new SyntaxError('Invalid JSON number');
  const first = text.charCodeAt(i);
  if (first === 0x30) {
    i += 1;
  } else if (first >= 0x31 && first <= 0x39) {
    i += 1;
    while (i < len && text.charCodeAt(i) >= 0x30 && text.charCodeAt(i) <= 0x39) i += 1;
  } else {
    throw new SyntaxError('Invalid JSON number');
  }
  if (i < len && text.charCodeAt(i) === 0x2e) {
    i += 1;
    if (i >= len || text.charCodeAt(i) < 0x30 || text.charCodeAt(i) > 0x39) throw new SyntaxError('Invalid JSON fraction');
    while (i < len && text.charCodeAt(i) >= 0x30 && text.charCodeAt(i) <= 0x39) i += 1;
  }
  if (i < len && (text.charCodeAt(i) === 0x65 || text.charCodeAt(i) === 0x45)) {
    i += 1;
    if (i < len && (text.charCodeAt(i) === 0x2b || text.charCodeAt(i) === 0x2d)) i += 1;
    if (i >= len || text.charCodeAt(i) < 0x30 || text.charCodeAt(i) > 0x39) throw new SyntaxError('Invalid JSON exponent');
    while (i < len && text.charCodeAt(i) >= 0x30 && text.charCodeAt(i) <= 0x39) i += 1;
  }
  return i;
}

/**
 * Iterative, zero-recursion RFC 8259 syntax validator used when container depth
 * exceeds `FAST_JSON_DEPTH`. Rejects any malformed JSON or nesting past `maxDepth`
 * before V8's `JSON.parse()` is called.
 */
export function verifyDeepJsonSyntax(text: string, maxDepth = MAX_JSON_NESTING_DEPTH): void {
  const len = text.length;
  // Stack values: 1 = object `{`, 2 = array `[`
  const stack = new Uint8Array(Math.min(maxDepth + 1, Math.max(256, Math.min(len, maxDepth + 1))));
  let sp = 0;
  // States: 0 = expect value, 1 = after value, 2 = expect object key or `}`, 3 = expect object key (after `,`)
  let state = 0;
  let i = 0;

  while (i < len) {
    while (i < len && isWs(text.charCodeAt(i))) i += 1;
    if (i >= len) break;
    const c = text.charCodeAt(i);

    if (state === 2 || state === 3) {
      if (c === 0x7d && state === 2) {
        sp -= 1;
        state = 1;
        i += 1;
        continue;
      }
      if (c !== 0x22) throw new SyntaxError('Expected JSON object key');
      i = scanStringEnd(text, i);
      while (i < len && isWs(text.charCodeAt(i))) i += 1;
      if (i >= len || text.charCodeAt(i) !== 0x3a) throw new SyntaxError('Expected colon after JSON object key');
      i += 1;
      state = 0;
      continue;
    }

    if (state === 0) {
      if (c === 0x5d && sp > 0 && stack[sp - 1] === 2) {
        // Note: only empty `[]` allows `]` in state 0; after `,` in array we use state 4 below.
        sp -= 1;
        state = 1;
        i += 1;
        continue;
      }
    }

    if (state === 0 || state === 4) {
      if (c === 0x7b) {
        if (sp >= maxDepth) throw new SyntaxError(`JSON nesting depth exceeds maximum (${maxDepth})`);
        stack[sp++] = 1;
        state = 2;
        i += 1;
      } else if (c === 0x5b) {
        if (sp >= maxDepth) throw new SyntaxError(`JSON nesting depth exceeds maximum (${maxDepth})`);
        stack[sp++] = 2;
        state = 0;
        i += 1;
      } else if (c === 0x22) {
        i = scanStringEnd(text, i);
        state = 1;
      } else if (c === 0x2d || (c >= 0x30 && c <= 0x39)) {
        i = scanNumberEnd(text, i);
        state = 1;
      } else if (c === 0x74 && text.startsWith('true', i)) {
        i += 4;
        state = 1;
      } else if (c === 0x66 && text.startsWith('false', i)) {
        i += 5;
        state = 1;
      } else if (c === 0x6e && text.startsWith('null', i)) {
        i += 4;
        state = 1;
      } else {
        throw new SyntaxError('Unexpected token in JSON');
      }
      continue;
    }

    // state === 1 (after value)
    if (sp === 0) throw new SyntaxError('Unexpected trailing token in JSON');
    const top = stack[sp - 1];
    if (c === 0x2c) {
      state = top === 1 ? 3 : 4;
      i += 1;
    } else if (c === 0x7d && top === 1) {
      sp -= 1;
      i += 1;
    } else if (c === 0x5d && top === 2) {
      sp -= 1;
      i += 1;
    } else {
      throw new SyntaxError('Expected comma or closing bracket in JSON');
    }
  }

  if (sp !== 0 || state !== 1) {
    throw new SyntaxError('Unexpected end of JSON input');
  }
}

/** Measure peak container depth; throws if `> maxDepth`, returns peak depth. */
export function measureJsonNestingDepth(text: string, maxDepth = MAX_JSON_NESTING_DEPTH): number {
  let depth = 0;
  let peak = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (inString) {
      if (code === 0x5c) i += 1;
      else if (code === 0x22) inString = false;
      continue;
    }
    if (code === 0x22) {
      inString = true;
    } else if (code === 0x7b || code === 0x5b) {
      depth += 1;
      if (depth > maxDepth) {
        throw new SyntaxError(`JSON nesting depth exceeds maximum (${maxDepth})`);
      }
      if (depth > peak) peak = depth;
    } else if (code === 0x7d || code === 0x5d) {
      if (depth > 0) depth -= 1;
    }
  }
  return peak;
}

/**
 * Parse JSON safely:
 *   - Enforces `maxDepth` (default 65,536) before entering V8.
 *   - Whenever nesting exceeds `FAST_JSON_DEPTH` (128), runs the iterative RFC 8259
 *     syntax validator first so malformed deep JSON never reaches V8's `JSON.parse()`.
 */
export function parseBoundedJson(text: string, maxDepth = MAX_JSON_NESTING_DEPTH): unknown {
  const peak = measureJsonNestingDepth(text, maxDepth);
  if (peak > FAST_JSON_DEPTH) {
    verifyDeepJsonSyntax(text, maxDepth);
  }
  return JSON.parse(text);
}
