export interface FirstExperienceEditorHandle {
  isDirty(): boolean;
  isBusy(): boolean;
  dispose(): void;
  requestDiscard(proceed: () => void): void;
}

export function renderFirstExperienceView(
  main: unknown,
  deps: {
    el: (tag: string, attrs?: Record<string, unknown>, ...kids: unknown[]) => unknown;
    api: (path: string, opts?: { method?: string; body?: Record<string, unknown> }) => Promise<Record<string, unknown>>;
    toast: (msg: string) => void;
    canEdit?: boolean;
  },
): Promise<FirstExperienceEditorHandle>;
