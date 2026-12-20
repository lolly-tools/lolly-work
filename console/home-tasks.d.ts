// SPDX-License-Identifier: MPL-2.0
import type { PartnerScope } from './partner-containment.js';
import type { ActionAccessContext, ActionRegistry } from './action-directory.js';

export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export const HOME_LAYOUT_KEY: string;

export function isTaskHomeEnabled(
  session: ActionAccessContext['session'],
  storage?: Pick<KeyValueStorage, 'getItem'> | null,
): boolean;

export function describeCurrentRole(ctx: ActionAccessContext): string;

export function readPinnedActionIds(
  session: ActionAccessContext['session'],
  storage?: Pick<KeyValueStorage, 'getItem'> | null,
): string[];

export function writePinnedActionIds(
  session: ActionAccessContext['session'],
  ids: string[],
  storage?: Pick<KeyValueStorage, 'setItem' | 'removeItem'> | null,
): string[];

export function classifyLoadError(
  err: unknown,
  nav?: { onLine?: boolean } | null,
): { status: 'offline' | 'denied' | 'unauthorized' | 'unavailable'; message: string };

export interface PartnerCandidate {
  scope?: PartnerScope;
  id: string;
  kind: string;
  label: string;
  subLabel?: string;
  programme: string;
  organisation: string;
  detail: string;
  href: string;
  copyRef: string;
  nextOwner: string;
  disambiguation: string;
  searchText: string;
}

export function buildPartnerCandidates(
  programmes: Array<{ id: string; name: string; description?: string; members?: unknown[] }>,
  peopleByProgramme: Map<string, { companies?: Array<{ id: string; name?: string }>; people?: Array<{ id?: string; name?: string; email?: string; company?: { id?: string; name?: string }; disabled?: boolean; joinedThrough?: string }> }>,
  instanceName: string,
): PartnerCandidate[];

export function registerTaskSourceLoader(
  name: string,
  loader: (deps: unknown) => Promise<{ status: string; items: unknown[]; message?: string; warning?: string }>,
): void;

export function unregisterTaskSourceLoader(name: string): boolean;

export function renderHomeTasksView(
  main: unknown,
  params: URLSearchParams | null | undefined,
  deps?: {
    el: (tag: string, attrs?: Record<string, unknown>, ...kids: unknown[]) => unknown;
    api: (path: string, opts?: Record<string, unknown>) => Promise<unknown>;
    session?: ActionAccessContext['session'];
    partnerReview?: (host: unknown, scope: PartnerScope | null) => void;
    canView?: (id: string) => boolean;
    canAction?: (action: string) => boolean;
    features?: Record<string, unknown>;
    instanceName?: string;
    navIcon?: (id: string) => unknown;
    openSpotlight?: (query?: string) => void;
    navigate?: (href: string) => void;
    lollyHref?: (path: string) => string;
    when?: (iso: string) => string;
    announce?: (msg: string) => void;
    toast?: (msg: string) => void;
    registry?: ActionRegistry;
    win?: unknown;
    navigator?: { onLine?: boolean; platform?: string };
    storage?: KeyValueStorage | null;
  },
): Promise<void>;
