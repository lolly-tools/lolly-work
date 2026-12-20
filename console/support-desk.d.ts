// SPDX-License-Identifier: MPL-2.0
import type { ActionAccessContext } from './action-directory.js';

export const SUPPORT_QUESTIONS: ReadonlyArray<Readonly<{ id: 'access' | 'denied' | 'export'; label: string; hint: string }>>;
export const SUPPORT_LANGUAGES: ReadonlyArray<Readonly<{ code: 'en' | 'de' | 'fr' | 'es' | 'ar'; label: string }>>;

export function renderSupportDeskView(
  main: unknown,
  params?: URLSearchParams | null,
  deps?: {
    el: (tag: string, attrs?: Record<string, unknown>, ...kids: unknown[]) => unknown;
    api: (path: string, opts?: Record<string, unknown>) => Promise<unknown>;
    session?: ActionAccessContext['session'];
    instanceName?: string;
    announce?: (msg: string) => void;
    toast?: (msg: string) => void;
    navigate?: (href: string) => void;
  },
): Promise<void>;
