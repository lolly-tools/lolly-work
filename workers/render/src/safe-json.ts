// SPDX-License-Identifier: MPL-2.0
/**
 * Pre-parse JSON nesting guard and Node runtime security floor for the isolated
 * Chromium render worker (CVE-2026-143941, CVE-2026-143942, CVE-2026-143943,
 * CVE-2026-143945, CVE-2026-143948, CVE-2026-123864, CVE-2026-111497).
 */

export const MAX_JSON_NESTING_DEPTH = 128;

export function unsupportedWorkerNodeMessage(version: string): string | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const ok =
    major === 24
      ? minor >= 24
      : major === 26
        ? minor > 15 || (minor === 15 && patch >= 1)
        : major > 26;
  if (ok) return null;
  return `Node ${major}.${minor}.${patch} is refused by lolly-render-worker (CVE-2026-143941, CVE-2026-143942, CVE-2026-143943, CVE-2026-143945, CVE-2026-143948, CVE-2026-123864). Use Node 26.15.1+ or 24.24.0+.`;
}

export function assertSupportedWorkerNode(version: string = process.versions.node): void {
  const refusal = unsupportedWorkerNodeMessage(version);
  if (refusal) throw new Error(refusal);
}

export function parseBoundedJson(text: string, maxDepth = MAX_JSON_NESTING_DEPTH): unknown {
  let depth = 0;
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
      if (depth > maxDepth) throw new SyntaxError(`JSON nesting depth exceeds maximum (${maxDepth})`);
    } else if (code === 0x7d || code === 0x5d) {
      if (depth > 0) depth -= 1;
    }
  }
  return JSON.parse(text);
}
