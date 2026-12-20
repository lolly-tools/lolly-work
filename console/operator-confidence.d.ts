// SPDX-License-Identifier: MPL-2.0
export function renderReadinessSetupPanel(host: unknown, deps?: Record<string, unknown>): Promise<{
  skipped: boolean;
  data?: Record<string, unknown>;
  error?: { status: string; message: string };
  element: unknown;
}>;

export function renderHealthChecksView(main: unknown, params?: URLSearchParams, deps?: Record<string, unknown>): Promise<{
  refresh: () => Promise<void>;
  element: unknown;
}>;

export function renderPolicyImpactPanel(host: unknown, deps?: Record<string, unknown>): {
  preview: () => Promise<void>;
  apply: () => Promise<void>;
  invalidate: () => void;
  getLastApplied: () => Record<string, unknown> | null;
  element: unknown;
};

export function renderRecoveryView(main: unknown, params?: URLSearchParams, deps?: Record<string, unknown>): Promise<{
  refresh: () => Promise<void>;
  element: unknown;
}>;

export function registerOperatorConfidence(opts: {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  registry?: { register: (def: any) => unknown } | null;
  registerView?: (id: string, def: { title: string; render: (main: unknown, params?: URLSearchParams) => unknown }) => void;
  viewDeps: () => Record<string, unknown>;
}): void;
