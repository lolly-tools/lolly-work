// SPDX-License-Identifier: MPL-2.0
import type { ConsoleMessage, Page, Response } from 'playwright-core';

export type RenderFailureClass =
  | 'CATALOG_SIGNATURE_FAILED'
  | 'PAGE_NOT_READY'
  | 'EXPORT_NOT_STARTED'
  | 'EXPORT_FAILED';

export interface ScrubbedHttpError {
  method: string;
  path: string;
  status: number;
  sameOrigin: boolean;
}

export interface DomDiagnosticSnapshot {
  catalogTrust: string | null;
  catalogRefused: string | null;
  webgpuUnsupported: boolean;
  orgGate: string | null;
  viewError: string | null;
  notFound: string | null;
  toolMounted: boolean;
}

export class ClassifiedRenderError extends Error {
  readonly failureClass: RenderFailureClass;
  constructor(failureClass: RenderFailureClass, message: string) {
    super(message);
    this.name = 'ClassifiedRenderError';
    this.failureClass = failureClass;
  }
}

const DOM_INSPECT_SCRIPT = `(() => {
  const doc = globalThis.document;
  if (!doc || !doc.documentElement) return null;
  const text = (sel) => {
    const el = doc.querySelector(sel);
    const raw = el && typeof el.textContent === 'string' ? el.textContent.trim() : '';
    return raw ? raw.slice(0, 300) : null;
  };
  const byId = (id) => {
    const el = doc.getElementById(id);
    const raw = el && typeof el.textContent === 'string' ? el.textContent.trim() : '';
    return raw ? raw.slice(0, 300) : null;
  };
  const ds = doc.documentElement.dataset || {};
  return {
    catalogTrust: typeof ds.catalogTrust === 'string' ? ds.catalogTrust : null,
    catalogRefused: byId('lolly-catalog-refused'),
    webgpuUnsupported: ds.webgpu === 'unsupported',
    orgGate: text('.org-gate'),
    viewError: text('#view > .error'),
    notFound: text('#view .not-found'),
    toolMounted: Boolean(doc.getElementById('tool-inputs') || doc.querySelector('#view.tool-view')),
  };
})()`;

/** Strip query strings, fragments, userinfo, and cross-origin paths from an HTTP URL. */
export function scrubDiagnosticUrl(rawUrl: string, shellOrigin: string): { path: string; sameOrigin: boolean } | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.origin === shellOrigin) {
    return { path: parsed.pathname || '/', sameOrigin: true };
  }
  return { path: `${parsed.origin}/...`, sameOrigin: false };
}

/** Scrub URLs, query parameters, fragments, and credentials from diagnostic text and cap length. */
export function scrubDiagnosticText(raw: string, shellOrigin: string, maxLen = 200): string {
  const withoutUrls = raw.replace(/https?:\/\/[^\s)'"<>]+/gi, (match) => {
    let core = match;
    let suffix = '';
    while (core.length > 0 && /[.,;:!?\]}]/.test(core[core.length - 1]!)) {
      suffix = core[core.length - 1]! + suffix;
      core = core.slice(0, -1);
    }
    try {
      const parsed = new URL(core);
      const clean = parsed.origin === shellOrigin ? (parsed.pathname || '/') : parsed.origin;
      return clean + suffix;
    } catch {
      return '[url]' + suffix;
    }
  });
  const withoutRelativeQueries = withoutUrls
    .replace(/(\/[A-Za-z0-9._~/-]*)[?#][^\s)'"<>]*/g, '$1')
    .replace(/(x-lw-render-read|authorization|bearer)([=:\s]+)[^\s,;)'"]+/gi, '$1$2[redacted]')
    .replace(/\s+/g, ' ')
    .trim();
  if (withoutRelativeQueries.length <= maxLen) return withoutRelativeQueries;
  if (maxLen <= 3) return withoutRelativeQueries.slice(0, maxLen);
  return `${withoutRelativeQueries.slice(0, maxLen - 3)}...`;
}

function isCatalogSignaturePath(pathname: string): boolean {
  return pathname === '/catalog/tools/index.sig.json' || pathname === '/api/v1/catalog/public-key';
}

export function createRenderDiagnostics(shellOrigin: string) {
  let lastHttpError: ScrubbedHttpError | null = null;
  let catalogSigHttpError: ScrubbedHttpError | null = null;
  let lastConsoleError: string | null = null;
  let autoExportError: string | null = null;
  let webgpuConsoleError: string | null = null;
  let lastPageError: string | null = null;
  let pageErrorAfterMount = false;
  let navigationError: string | null = null;
  let exportStarted = false;
  let dom: DomDiagnosticSnapshot | null = null;
  let closed = false;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let sigFailTimer: ReturnType<typeof setTimeout> | undefined;
  let activePage: Page | null = null;

  let terminalReason: { preferredClass?: RenderFailureClass; message: string } | null = null;
  let rejectTerminal!: (reason: Error) => void;
  const terminalFailure = new Promise<never>((_, reject) => { rejectTerminal = reject; });
  void terminalFailure.catch(() => {});

  const triggerTerminal = (preferredClass: RenderFailureClass, message: string): void => {
    if (closed || terminalReason) return;
    terminalReason = { preferredClass, message };
    rejectTerminal(new Error(message));
  };

  const inspectDomOnce = async (page: Page | null): Promise<DomDiagnosticSnapshot | null> => {
    if (!page || closed || typeof (page as { evaluate?: unknown }).evaluate !== 'function') return dom;
    try {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const evaluated = await Promise.race([
        page.evaluate(DOM_INSPECT_SCRIPT) as Promise<unknown>,
        new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 250); }),
      ]);
      clearTimeout(timer);
      if (evaluated && typeof evaluated === 'object') {
        const snap = evaluated as Record<string, unknown>;
        dom = {
          catalogTrust: typeof snap.catalogTrust === 'string' ? snap.catalogTrust : null,
          catalogRefused: typeof snap.catalogRefused === 'string' && snap.catalogRefused ? snap.catalogRefused : null,
          webgpuUnsupported: snap.webgpuUnsupported === true,
          orgGate: typeof snap.orgGate === 'string' && snap.orgGate ? snap.orgGate : null,
          viewError: typeof snap.viewError === 'string' && snap.viewError ? snap.viewError : null,
          notFound: typeof snap.notFound === 'string' && snap.notFound ? snap.notFound : null,
          toolMounted: snap.toolMounted === true,
        };
      }
    } catch {
      /* Ignore evaluation failures while navigation or teardown is in progress. */
    }
    return dom;
  };

  const checkDomTerminal = (snap: DomDiagnosticSnapshot | null): void => {
    if (!snap || closed || terminalReason) return;
    if (snap.catalogTrust === 'refused' || snap.catalogRefused) {
      triggerTerminal('CATALOG_SIGNATURE_FAILED', 'Catalog signature verification failed in shell.');
      return;
    }
    if (snap.webgpuUnsupported) {
      triggerTerminal('PAGE_NOT_READY', 'Shell WebGPU startup check failed.');
      return;
    }
    if (snap.orgGate) {
      triggerTerminal('PAGE_NOT_READY', 'Shell access gate blocked the render page.');
      return;
    }
    if ((snap.viewError || snap.notFound) && !snap.toolMounted) {
      if (catalogSigHttpError && catalogSigHttpError.status !== 404) {
        triggerTerminal('CATALOG_SIGNATURE_FAILED', 'Catalog signature request failed.');
      } else {
        triggerTerminal('PAGE_NOT_READY', snap.notFound ? 'Requested tool view was not found.' : 'Tool view failed before inputs mounted.');
      }
    }
  };

  const armCatalogSignatureFailure = (): void => {
    if (closed || terminalReason || sigFailTimer) return;
    sigFailTimer = setTimeout(() => {
      sigFailTimer = undefined;
      void (async () => {
        const snap = await inspectDomOnce(activePage);
        if (closed || terminalReason) return;
        checkDomTerminal(snap);
        if (!terminalReason && catalogSigHttpError && (catalogSigHttpError.status !== 404 || snap?.catalogTrust !== 'unsigned-dev')) {
          triggerTerminal('CATALOG_SIGNATURE_FAILED', `Catalog signature request failed (HTTP ${catalogSigHttpError.status}).`);
        }
      })();
    }, 60);
  };

  const recordHttp = (method: string, rawUrl: string, status: number): void => {
    if (closed || (status >= 200 && status < 300) || status === 304) return;
    const scrubbed = scrubDiagnosticUrl(rawUrl, shellOrigin);
    if (!scrubbed) return;
    const entry: ScrubbedHttpError = {
      method: (method || 'GET').toUpperCase(),
      path: scrubbed.path,
      status,
      sameOrigin: scrubbed.sameOrigin,
    };
    lastHttpError = entry;
    if (scrubbed.sameOrigin && isCatalogSignaturePath(scrubbed.path)) {
      catalogSigHttpError = entry;
      if (status >= 500 || status === 401 || status === 403) {
        armCatalogSignatureFailure();
      }
    }
  };

  const recordConsole = (type: string, rawText: string): void => {
    if (closed || !rawText || rawText.startsWith('[lolly:assets]')) return;
    if (/^(?:\[warn\] )?Auto-export (?:failed|did not start):/.test(rawText)) {
      const clean = scrubDiagnosticText(rawText, shellOrigin, 200);
      autoExportError = clean;
      lastConsoleError = clean;
      triggerTerminal('EXPORT_FAILED', clean);
      return;
    }
    if (rawText.startsWith('[lolly] WebGPU is required and unavailable:')) {
      const clean = scrubDiagnosticText(rawText, shellOrigin, 200);
      webgpuConsoleError = clean;
      lastConsoleError = clean;
      triggerTerminal('PAGE_NOT_READY', clean);
      return;
    }
    if (type === 'error' || rawText.startsWith('[lolly]')) {
      lastConsoleError = scrubDiagnosticText(rawText, shellOrigin, 200);
    }
  };

  const recordPageError = (err: unknown): void => {
    if (closed || !err) return;
    const raw = err instanceof Error ? err.message : String(err);
    lastPageError = scrubDiagnosticText(raw, shellOrigin, 200);
    if (exportStarted || dom?.toolMounted) pageErrorAfterMount = true;
  };

  const onConsole = (msg: ConsoleMessage): void => {
    if (!msg || typeof msg.text !== 'function') return;
    const type = typeof msg.type === 'function' ? msg.type() : 'log';
    recordConsole(type, msg.text());
  };
  const onPageError = (err: Error): void => { recordPageError(err); };
  const onResponse = (res: Response): void => {
    if (!res || typeof res.status !== 'function' || typeof res.url !== 'function') return;
    const status = res.status();
    if ((status >= 200 && status < 300) || status === 304) return;
    const req = typeof res.request === 'function' ? res.request() : null;
    const method = req && typeof req.method === 'function' ? req.method() : 'GET';
    recordHttp(method, res.url(), status);
  };

  const attach = (page: Page): (() => void) => {
    activePage = page;
    page.on?.('console', onConsole);
    page.on?.('pageerror', onPageError);
    page.on?.('response', onResponse);
    return () => {
      closed = true;
      clearInterval(pollTimer);
      clearTimeout(sigFailTimer);
      pollTimer = undefined;
      sigFailTimer = undefined;
      page.off?.('console', onConsole);
      page.off?.('pageerror', onPageError);
      page.off?.('response', onResponse);
      activePage = null;
    };
  };

  const startDomMonitor = (page: Page): void => {
    if (closed || pollTimer || typeof (page as { evaluate?: unknown }).evaluate !== 'function') return;
    let polling = false;
    const tick = () => {
      if (closed || polling || terminalReason) return;
      polling = true;
      void inspectDomOnce(page).then((snap) => {
        polling = false;
        checkDomTerminal(snap);
      });
    };
    tick();
    pollTimer = setInterval(tick, 120);
  };

  const classify = (err: unknown, phase: 'navigation' | 'wait' | 'container'): RenderFailureClass => {
    if (dom?.catalogTrust === 'refused' || dom?.catalogRefused) return 'CATALOG_SIGNATURE_FAILED';
    if (catalogSigHttpError && (catalogSigHttpError.status !== 404 || dom?.catalogTrust !== 'unsigned-dev')) {
      return 'CATALOG_SIGNATURE_FAILED';
    }
    if (terminalReason?.preferredClass === 'CATALOG_SIGNATURE_FAILED') return 'CATALOG_SIGNATURE_FAILED';
    if (
      phase === 'navigation'
      || navigationError !== null
      || webgpuConsoleError !== null
      || dom?.webgpuUnsupported
      || dom?.orgGate !== null && dom?.orgGate !== undefined
      || ((dom?.viewError || dom?.notFound) && !dom?.toolMounted)
      || terminalReason?.preferredClass === 'PAGE_NOT_READY'
    ) {
      return 'PAGE_NOT_READY';
    }
    if (
      phase === 'container'
      || autoExportError !== null
      || exportStarted
      || pageErrorAfterMount
      || terminalReason?.preferredClass === 'EXPORT_FAILED'
      || (err instanceof Error && /Motion export (?:stalled|exceeded)|exceeds 32 MiB|did not produce/.test(err.message))
    ) {
      return 'EXPORT_FAILED';
    }
    if (dom !== null && !dom.toolMounted) {
      return 'PAGE_NOT_READY';
    }
    return 'EXPORT_NOT_STARTED';
  };

  const buildDiagnosticSuffix = (failureClass: RenderFailureClass, baseMessage: string): string => {
    const parts: string[] = [];
    const httpErr = failureClass === 'CATALOG_SIGNATURE_FAILED' && catalogSigHttpError ? catalogSigHttpError : lastHttpError;
    if (httpErr) {
      parts.push(`lastHttpError: ${httpErr.method} ${httpErr.path} -> ${httpErr.status}`);
    }
    const rawBanner = dom?.catalogRefused ?? dom?.orgGate ?? dom?.viewError ?? dom?.notFound ?? null;
    const shellBanner = rawBanner ? scrubDiagnosticText(rawBanner, shellOrigin, 200) : null;
    if (shellBanner && shellBanner !== baseMessage) {
      parts.push(`shellError: "${shellBanner.replace(/"/g, "'")}"`);
    }
    if (lastPageError && lastPageError !== baseMessage) {
      parts.push(`pageError: "${lastPageError.replace(/"/g, "'")}"`);
    }
    if (lastConsoleError && lastConsoleError !== baseMessage && lastConsoleError !== shellBanner) {
      parts.push(`consoleError: "${lastConsoleError.replace(/"/g, "'")}"`);
    }
    return parts.length ? ` (${parts.join('; ')})` : '';
  };

  const classifyAndWrap = async (
    err: unknown,
    page: Page | null,
    phase: 'navigation' | 'wait' | 'container',
  ): Promise<ClassifiedRenderError> => {
    if (err instanceof ClassifiedRenderError) return err;
    if (phase === 'navigation') {
      navigationError ??= scrubDiagnosticText(err instanceof Error ? err.message : String(err), shellOrigin, 200);
    }
    await inspectDomOnce(page);
    const failureClass = classify(err, phase);
    const rawReason = terminalReason?.message ?? (err instanceof Error ? err.message : String(err));
    const baseReason = scrubDiagnosticText(rawReason || 'Render failed', shellOrigin, 200);
    const suffix = buildDiagnosticSuffix(failureClass, baseReason);
    return new ClassifiedRenderError(failureClass, `[${failureClass}] ${baseReason}${suffix}`);
  };

  return {
    terminalFailure,
    recordHttp,
    recordConsole,
    recordPageError,
    noteExportStarted: () => { exportStarted = true; },
    attach,
    startDomMonitor,
    classifyAndWrap,
  };
}
