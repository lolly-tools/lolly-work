// SPDX-License-Identifier: MPL-2.0
import type { SpotlightItem } from './spotlight.js';

export interface FirstQuestionSpec {
  prompt: string;
  hint?: string;
  placeholder?: string;
  emptyText?: string;
  emptyInstanceText?: string;
  source: string;
  multiStep?: boolean;
  steps?: readonly string[];
  confirmLabel?: string;
  directHref?: string;
  directLabel?: string;
  outcomeNote?: string;
  nextOwner?: string;
}

export interface ActionAccessContext {
  session?: {
    kind?: string;
    user?: { sub?: string; email?: string; role?: string; groups?: string[] };
    console?: { views?: Record<string, boolean>; actions?: string[] };
  } | null;
  role?: string;
  features?: Record<string, unknown>;
  authenticated?: boolean;
  canView?: (viewId: string) => boolean;
  canAction?: (actionId: string) => boolean;
}

export interface NormalizedAccessContext {
  session: ActionAccessContext['session'];
  role: string;
  features: Record<string, unknown>;
  authenticated: boolean;
  canView: (viewId: string) => boolean;
  canAction: (actionId: string) => boolean;
}

export interface ConsoleActionDefinition {
  id: string;
  title: string;
  summary?: string;
  category?: string;
  icon?: string;
  aliases?: readonly string[];
  keywords?: string;
  requiresViews?: readonly string[];
  requiresAnyView?: readonly string[];
  requiresActions?: readonly string[];
  requiresAnyAction?: readonly string[];
  roles?: readonly string[] | null;
  featureAvailable?: (ctx: NormalizedAccessContext) => boolean;
  destination: string;
  resolveDestination?: (ctx: NormalizedAccessContext) => string;
  taskHref?: string;
  returnPath?: string;
  pinnable?: boolean;
  readOnlyOnOpen?: boolean;
  firstQuestion?: FirstQuestionSpec;
}

export interface ActionRegistry {
  register(def: ConsoleActionDefinition): ConsoleActionDefinition;
  override(id: string, patch: Partial<ConsoleActionDefinition>): ConsoleActionDefinition;
  unregister(id: string): boolean;
  listPermitted(ctx: ActionAccessContext): ConsoleActionDefinition[];
  getPermitted(id: string, ctx: ActionAccessContext): ConsoleActionDefinition | null;
  search(query: string, ctx: ActionAccessContext): ConsoleActionDefinition[];
  toSpotlightItems(
    ctx: ActionAccessContext,
    opts?: { navIcon?: (iconId: string) => unknown },
  ): Array<SpotlightItem & { actionId: string; aliases: string[]; readOnlyOnOpen: boolean }>;
  emptyStateSuggestions(
    ctx: ActionAccessContext,
    opts?: { excludeIds?: string[]; limit?: number },
  ): ConsoleActionDefinition[];
}

export const BUILTIN_ACTIONS: readonly ConsoleActionDefinition[];
export const defaultActionRegistry: ActionRegistry;
export function normalizeAccessContext(input?: ActionAccessContext): NormalizedAccessContext;
export function isActionPermitted(action: ConsoleActionDefinition, ctx: ActionAccessContext): boolean;
export function resolveActionDestination(action: ConsoleActionDefinition, ctx: ActionAccessContext): string;
export function resolveActionHref(action: ConsoleActionDefinition, ctx: ActionAccessContext): string;
export function scoreActionMatch(query: string, action: ConsoleActionDefinition): number;
export function createActionRegistry(initialActions?: readonly ConsoleActionDefinition[]): ActionRegistry;
