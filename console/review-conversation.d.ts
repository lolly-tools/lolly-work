export const QUEUE_POSITION_KEY: string;
export const PROOF_PART_BYTES: number;
export interface QueueStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}
export function hasReviewConversationCapability(source: unknown): boolean;
export function isItemApprovable(approval: unknown): boolean;
export function isWaitingState(state: string): boolean;
export function isTerminalState(state: string): boolean;
export function nextOwnerLabel(approval: unknown): string;
export function stateDisplay(state: string): { cls: string; label: string };
export function formatTimeMs(ms: number): string;
export function formatAnchorLabel(anchor: unknown): string;
export function formatDueTime(iso?: string | null): string | null;
export function saveQueuePosition(
  state: { focusId?: string; scrollY?: number; filter?: string; returnHref?: string },
  storage?: QueueStorageLike | null,
): boolean;
export function restoreQueuePosition(storage?: QueueStorageLike | null): {
  focusId: string;
  scrollY: number;
  filter: string;
  returnHref: string;
  savedAt: number;
} | null;
export function clearQueuePosition(storage?: QueueStorageLike | null): void;
export function renderVersionComparison(approval: Record<string, unknown>, deps?: Record<string, unknown>): {
  element: any;
  selectVersion: (which: 'previous' | 'current') => void;
  getActive: () => 'previous' | 'current';
} | null;
export function renderConversationTimeline(approval: Record<string, unknown>, deps?: Record<string, unknown>): any;
export function deliveryReviewSection(el: (...args: any[]) => any, approval: Record<string, unknown>, opts?: Record<string, unknown>): any;
export function renderReviewConversationCard(approval: Record<string, unknown>, opts?: Record<string, unknown>): any;
export function uploadApprovalProofFile(file: unknown, approval: Record<string, unknown>, deps?: Record<string, unknown>): Promise<Record<string, unknown>>;
