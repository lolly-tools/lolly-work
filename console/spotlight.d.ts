export interface SpotlightItem {
  id?: string;
  kind?: string;
  title: string;
  sub?: string;
  aliases?: string[];
  keywords?: string;
  href?: string;
  badge?: string;
  current?: boolean;
  featured?: boolean;
  keepFocus?: boolean;
  icon?: () => unknown;
  run?: () => void;
}

export interface SpotlightController {
  open(initialQuery?: string): void;
  close(opts?: { restoreFocus?: boolean }): void;
  isOpen(): boolean;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  panel: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  input: any;
}

export function svgIcon(paths: string, cls?: string, strokeWidth?: string, doc?: unknown): unknown;
export function wireCopyFeedback(
  button: unknown,
  getValue: string | (() => string),
  opts?: {
    idleLabel?: string;
    copiedLabel?: string;
    durationMs?: number;
    message?: string;
    toast?: (msg: string) => void;
    onFallback?: () => void;
  },
): () => Promise<boolean>;

export function mountConsoleSpotlight(opts: {
  el: (tag: string, attrs?: Record<string, unknown>, ...kids: unknown[]) => unknown;
  getTasks?: () => SpotlightItem[];
  getSections?: () => SpotlightItem[];
  getActions?: () => SpotlightItem[];
  loadDocs?: () => Promise<SpotlightItem[]> | SpotlightItem[];
  onNavigate?: (href: string) => void;
  reducedMotion?: () => boolean;
  win?: unknown;
}): SpotlightController;

export function moveFocusSpatially(direction: string, win?: unknown): unknown;
export function installSpatialFocusNav(win?: unknown): void;
