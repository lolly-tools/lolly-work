// SPDX-License-Identifier: MPL-2.0
export type PartnerScope = { programmeId: string; companyId?: string; userId?: string };

export function mountPartnerContainment(host: unknown, scope: PartnerScope | null, deps: {
  el(tag: string, attrs: Record<string, unknown>, ...children: unknown[]): unknown;
  api(path: string, options?: { method: string; body: unknown }): Promise<unknown>;
  exitCard?(programme: unknown, options: unknown): unknown;
}): Promise<void> | void;
