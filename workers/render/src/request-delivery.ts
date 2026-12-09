// SPDX-License-Identifier: MPL-2.0
import type { APIResponse, Route } from 'playwright-core';
import { REQUEST_BUDGET_FLOOR, RENDER_MAX_BYTES, RESPONSE_MAX_BYTES } from './request-budget.ts';

/** One render's allowance: requests, bytes per response and bytes in all.
 *  A render of the shell takes its request count from ./request-budget.ts;
 *  a rasterise, which runs no app code, keeps the floor. */
export class ResponseBudget {
  private requests = 0;
  private bytes = 0;
  readonly responseBytes: number;
  readonly totalBytes: number;
  readonly requestCount: number;
  constructor(responseBytes = RESPONSE_MAX_BYTES, totalBytes = RENDER_MAX_BYTES, requestCount = REQUEST_BUDGET_FLOOR) {
    this.responseBytes = responseBytes; this.totalBytes = totalBytes; this.requestCount = requestCount;
  }
  begin(): void {
    if (++this.requests > this.requestCount) throw new Error('Render request count exceeds the response budget.');
  }
  check(bytes: number): void {
    if (bytes > this.responseBytes || this.bytes + bytes > this.totalBytes) throw new Error('Render resources exceed the response budget.');
  }
  add(bytes: number): void { this.check(bytes); this.bytes += bytes; }
}

/** Deliver one response while keeping its status and bytes inside the render budget. */
export async function deliverResponse(route: Route, budget: ResponseBudget, signal: AbortSignal, options: {
  timeout: number;
  headers?: Record<string, string>;
  verify?: (response: APIResponse) => void;
  onResponse?: (status: number) => void;
}): Promise<void> {
  signal.throwIfAborted();
  budget.begin();
  const response = await route.fetch({ maxRedirects: 0, timeout: options.timeout, ...(options.headers ? { headers: options.headers } : {}) });
  try {
    signal.throwIfAborted();
    const status = response.status();
    options.onResponse?.(status);
    if (status >= 300 && status < 400 && status !== 304) {
      await route.abort('blockedbyclient');
      return;
    }
    options.verify?.(response);
    const declared = Number(response.headers()['content-length']);
    if (Number.isFinite(declared)) budget.check(declared);
    const body = await response.body();
    signal.throwIfAborted();
    budget.add(body.byteLength);
    await route.fulfill({ response, body });
  } finally {
    await response.dispose();
  }
}
