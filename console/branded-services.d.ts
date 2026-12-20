// SPDX-License-Identifier: MPL-2.0
export function renderBrandedServicesView(
  main: unknown,
  params?: URLSearchParams,
  deps?: Record<string, unknown>,
): Promise<{
  refresh: () => Promise<void>;
  element: unknown;
}>;

export function registerBrandedServices(opts: {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  registry?: { register: (def: any) => unknown } | null;
  registerView?: (id: string, def: { title: string; render: (main: unknown, params?: URLSearchParams) => unknown }) => void;
  viewDeps?: () => Record<string, unknown>;
}): void;
