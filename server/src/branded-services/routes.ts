// SPDX-License-Identifier: MPL-2.0
/**
 * HTTP routes for Plan 91 isolated branded services.
 *
 * Feature-flagged and disabled by default (`config.brandedServices.enabled`).
 * When disabled, every route returns 404 so default SUSE deployments have zero
 * behaviour change.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { createRouter } from '../api/router.ts';
import { readJson, sendError, sendJson } from '../api/router.ts';
import { matchesEtag } from '../api/file-delivery.ts';
import {
  BrandedServiceError,
  BrandedServicesStore,
  type SubmissionInput,
} from './store.ts';
import {
  brandedServicesConfig,
  type BrandedServicesConfig,
  type OrganisationPackSource,
  type PublicBrandSubset,
} from './types.ts';

type Router = ReturnType<typeof createRouter>;

export interface BrandedServicesRouteDeps {
  config: { brandedServices?: Partial<BrandedServicesConfig> };
  now?: () => Date;
  initialPacks?: OrganisationPackSource[];
  /** Existing Work console admin check (optional; recipient-admin tokens work without donor/Work credentials). */
  currentWorkAdmin?: (req: IncomingMessage) => Promise<{ id: string; role: string } | null>;
  audit?: (actor: string, action: string, target: string, detail?: Record<string, unknown>) => Promise<unknown>;
}

function escapeHtml(value: string): string {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function renderPublicServiceHtml(bundle: PublicBrandSubset, requestedLang?: string): string {
  const chosenTranslation =
    bundle.translations.find((t) => t.locale === requestedLang) ??
    bundle.translations.find((t) => t.locale === bundle.locale) ??
    bundle.translations[0];
  const lang = chosenTranslation?.locale ?? bundle.locale;
  const dir = chosenTranslation?.direction ?? 'ltr';
  const heading = chosenTranslation?.heading ?? bundle.firstUsePolicy.task;
  const taskSummary = chosenTranslation?.taskSummary ?? bundle.tagline;
  const exitLabel = chosenTranslation?.sharedDeviceExitLabel ?? 'Clear shared device session';
  const staffLabel = chosenTranslation?.staffEntranceLabel ?? 'Staff entrance';

  const tasksHtml = bundle.exampleTasks
    .map(
      (task) => `<article class="bs-card" data-task-mode="${escapeHtml(task.mode)}">
  <h3>${escapeHtml(task.title)}</h3>
  <p>${escapeHtml(task.summary)}</p>
  <p><strong>Mode:</strong> ${task.mode === 'local-anonymous' ? 'Local anonymous authoring (zero server upload, works offline after load)' : 'Opt-in scoped submission (staff review required before public release)'}</p>
  <p><strong>Accessible alternative:</strong> ${escapeHtml(task.accessibleAlternative)}</p>
  <details>
    <summary>Printable instructions</summary>
    <ol>${task.printableInstructions.map((step) => `<li>${escapeHtml(step)}</li>`).join('')}</ol>
  </details>
</article>`,
    )
    .join('\n');

  const langLinks = bundle.translations
    .map(
      (t) =>
        `<a href="?lang=${encodeURIComponent(t.locale)}"${t.locale === lang ? ' aria-current="page"' : ''}>${escapeHtml(t.locale.toUpperCase())}</a>`,
    )
    .join(' ');

  return `<!doctype html>
<html lang="${escapeHtml(lang)}" dir="${escapeHtml(dir)}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(bundle.organisationName)} - ${escapeHtml(heading)}</title>
  <style>
    :root { --bs-primary: ${escapeHtml(bundle.theme.primaryColor)}; --bs-surface: ${escapeHtml(bundle.theme.surfaceColor)}; --bs-text: ${escapeHtml(bundle.theme.textColor)}; }
    body { font-family: system-ui, -apple-system, sans-serif; background: var(--bs-surface); color: var(--bs-text); margin: 0; padding: 1.25rem; line-height: 1.5; }
    main { max-width: 48rem; margin: 0 auto; }
    .bs-card { background: #fff; border: 1px solid #cbd5e1; border-radius: 0.5rem; padding: 1rem; margin: 1rem 0; }
    .bs-notice { border-left: 4px solid var(--bs-primary); padding: 0.75rem 1rem; background: #fff; margin: 1rem 0; }
    .bs-btn { display: inline-block; padding: 0.6rem 1rem; border-radius: 0.375rem; border: 1px solid var(--bs-primary); background: var(--bs-primary); color: #fff; text-decoration: none; cursor: pointer; font: inherit; }
    .bs-btn-secondary { background: #fff; color: var(--bs-text); }
    .bs-footer { margin-top: 2rem; border-top: 1px solid #cbd5e1; padding-top: 1rem; display: flex; flex-wrap: wrap; gap: 1rem; justify-content: space-between; }
    @media print { .no-print { display: none; } }
  </style>
</head>
<body data-org-slug="${escapeHtml(bundle.orgSlug)}" data-cache-key="${escapeHtml(bundle.cacheKey)}">
  <main>
    <header>
      <p><small>${escapeHtml(bundle.commitmentNotice)}</small></p>
      <nav aria-label="Language" class="no-print">${langLinks}</nav>
      <h1>${escapeHtml(bundle.organisationName)}</h1>
      <h2>${escapeHtml(heading)}</h2>
      <p>${escapeHtml(taskSummary)}</p>
    </header>

    <section class="bs-notice" aria-label="First-use policy">
      <h3>Before you start</h3>
      <dl>
        <dt>Organisation</dt><dd>${escapeHtml(bundle.firstUsePolicy.organisationName)}</dd>
        <dt>Task</dt><dd>${escapeHtml(bundle.firstUsePolicy.task)}</dd>
        <dt>What stays local</dt><dd>${escapeHtml(bundle.firstUsePolicy.staysLocal)}</dd>
        <dt>What is sent</dt><dd>${escapeHtml(bundle.firstUsePolicy.sentToServer)}</dd>
        <dt>Who sees it</dt><dd>${escapeHtml(bundle.firstUsePolicy.whoSeesIt)}</dd>
        <dt>Retention</dt><dd>${escapeHtml(String(bundle.firstUsePolicy.retentionDays))} days for submitted items (0 server retention for local downloads)</dd>
        <dt>Where to get help</dt><dd>${escapeHtml(bundle.firstUsePolicy.whereToGetHelp)}</dd>
      </dl>
    </section>

    <section aria-label="Available tasks">
      ${tasksHtml}
    </section>

    <section class="bs-card no-print" aria-label="Shared device safety">
      <h3>Shared device exit</h3>
      <p>${escapeHtml(bundle.firstUsePolicy.sharedDeviceExit)}</p>
      <button type="button" class="bs-btn bs-btn-secondary" id="bs-shared-exit">${escapeHtml(exitLabel)}</button>
      <p id="bs-exit-status" role="status" aria-live="polite"></p>
    </section>

    <footer class="bs-footer">
      <span>Help: ${escapeHtml(bundle.contact.supportEmail)} (${escapeHtml(bundle.contact.responseExpectation)})</span>
      <a href="${escapeHtml(bundle.staffEntranceUrl)}" class="no-print" data-staff-entrance="true">${escapeHtml(staffLabel)}</a>
    </footer>
  </main>
  <script>
    (function(){
      var btn = document.getElementById('bs-shared-exit');
      var status = document.getElementById('bs-exit-status');
      if (!btn) return;
      btn.addEventListener('click', function(){
        try { sessionStorage.clear(); } catch (e) {}
        try { localStorage.clear(); } catch (e) {}
        if (status) status.textContent = 'Shared device session cleared. You can close this tab safely.';
      });
    })();
  </script>
</body>
</html>`;
}

function extractRecipientToken(req: IncomingMessage): string | null {
  const headerToken = req.headers['x-branded-admin-token'];
  if (typeof headerToken === 'string' && headerToken.trim()) return headerToken.trim();
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    const token = auth.slice(7).trim();
    if (token.startsWith('bsadm_')) return token;
  }
  return null;
}

function clientKeyFrom(req: IncomingMessage): string {
  const forwarded = req.headers['x-forwarded-for'];
  const first = typeof forwarded === 'string' ? forwarded.split(',')[0]?.trim() : '';
  return first || req.socket?.remoteAddress || 'anonymous-client';
}

function sendBrandedError(res: ServerResponse, err: unknown): void {
  if (err instanceof BrandedServiceError) {
    const extraHeaders =
      err.retryAfterSec !== undefined ? { 'retry-after': String(err.retryAfterSec) } : undefined;
    sendJson(res, err.status, { error: { code: err.code, message: err.message } }, extraHeaders);
    return;
  }
  const message = err instanceof Error ? err.message : 'Branded service error';
  sendError(res, 400, 'BAD_REQUEST', message);
}

export function registerBrandedServiceRoutes(
  router: Router,
  deps: BrandedServicesRouteDeps,
): { store: BrandedServicesStore; enabled: () => boolean } {
  const cfg = brandedServicesConfig(deps.config);
  const store = new BrandedServicesStore(cfg, deps.now);
  if (cfg.enabled && deps.initialPacks?.length) {
    for (const pack of deps.initialPacks) {
      store.provisionOrganisation(pack, 'bootstrap');
    }
  }

  const enabled = () => cfg.enabled;

  const guardEnabled = (res: ServerResponse): boolean => {
    if (enabled()) return true;
    sendError(res, 404, 'BRANDED_SERVICES_DISABLED', 'Branded services are not enabled on this instance.');
    return false;
  };

  /**
   * Authorize either:
   *  1) An org-scoped recipient-admin token (`bsadm_*`) with no donor credentials required.
   *     Strictly bound to its own `orgSlug`; cross-org attempts fail closed with 403.
   *  2) An authorised Work console admin/owner (for platform setup / console UI).
   */
  async function authorizeOrgAdmin(
    req: IncomingMessage,
    res: ServerResponse,
    targetSlug: string,
  ): Promise<{ actor: string; mode: 'recipient-admin' | 'work-admin'; orgSlug?: string } | null> {
    const rawToken = extractRecipientToken(req);
    if (rawToken) {
      const admin = store.authenticateRecipientAdmin(rawToken);
      if (!admin) {
        sendError(res, 401, 'INVALID_RECIPIENT_TOKEN', 'Recipient administrator credential is invalid or revoked.');
        return null;
      }
      if (admin.orgSlug !== targetSlug) {
        sendError(
          res,
          403,
          'CROSS_ORG_DENIED',
          'This recipient administrator credential cannot access another organisation.',
        );
        return null;
      }
      return { actor: `recipient:${admin.id}`, mode: 'recipient-admin', orgSlug: admin.orgSlug };
    }

    const workAdmin = deps.currentWorkAdmin ? await deps.currentWorkAdmin(req) : null;
    if (workAdmin && (workAdmin.role === 'owner' || workAdmin.role === 'admin')) {
      return { actor: `work:${workAdmin.id}`, mode: 'work-admin' };
    }
    sendError(res, 401, 'UNAUTHORIZED', 'Recipient administrator or staff authentication is required.');
    return null;
  }

  // ── Public visitor landing & bundles (anonymous, zero private leakage) ────

  const handleServicePage = async (req: IncomingMessage, res: ServerResponse, ctx: { params: Record<string, string>; url: URL }, headOnly: boolean) => {
    if (!guardEnabled(res)) return;
    try {
      const bundle = store.getPublicBundle(ctx.params.slug ?? '');
      const lang = ctx.url.searchParams.get('lang') ?? undefined;
      const html = renderPublicServiceHtml(bundle, lang);
      const etag = `"page:${bundle.cacheKey}:${lang ?? bundle.locale}"`;
      if (matchesEtag(req.headers['if-none-match'], etag)) {
        res.writeHead(304, { etag, 'content-type': 'text/html; charset=utf-8' });
        res.end();
        return;
      }
      const bytes = Buffer.from(html, 'utf8');
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-length': String(bytes.length),
        etag,
        'x-branded-cache-key': bundle.cacheKey,
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'",
      });
      res.end(headOnly ? undefined : bytes);
    } catch (err) {
      sendBrandedError(res, err);
    }
  };

  router.add('GET', '/services/:slug', (req, res, ctx) => handleServicePage(req, res, ctx, false), { delivery: 'public-revalidate' });
  router.add('HEAD', '/services/:slug', (req, res, ctx) => handleServicePage(req, res, ctx, true), { delivery: 'public-revalidate' });

  const handlePublicBundle = async (req: IncomingMessage, res: ServerResponse, ctx: { params: Record<string, string> }, headOnly: boolean) => {
    if (!guardEnabled(res)) return;
    try {
      const bundle = store.getPublicBundle(ctx.params.slug ?? '');
      if (matchesEtag(req.headers['if-none-match'], bundle.etag)) {
        res.writeHead(304, { etag: bundle.etag, 'x-branded-cache-key': bundle.cacheKey });
        res.end();
        return;
      }
      if (headOnly) {
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          etag: bundle.etag,
          'x-branded-cache-key': bundle.cacheKey,
        });
        res.end();
        return;
      }
      sendJson(res, 200, bundle, { etag: bundle.etag, 'x-branded-cache-key': bundle.cacheKey });
    } catch (err) {
      sendBrandedError(res, err);
    }
  };

  router.add('GET', '/api/v1/branded-services/:slug/public', (req, res, ctx) => handlePublicBundle(req, res, ctx, false), { delivery: 'public-revalidate' });
  router.add('HEAD', '/api/v1/branded-services/:slug/public', (req, res, ctx) => handlePublicBundle(req, res, ctx, true), { delivery: 'public-revalidate' });

  const handleOfflineManifest = async (req: IncomingMessage, res: ServerResponse, ctx: { params: Record<string, string> }, headOnly: boolean) => {
    if (!guardEnabled(res)) return;
    try {
      const manifest = store.getOfflineManifest(ctx.params.slug ?? '');
      const etag = `"${manifest.cacheKey}"`;
      if (matchesEtag(req.headers['if-none-match'], etag)) {
        res.writeHead(304, { etag, 'x-branded-cache-key': manifest.cacheKey });
        res.end();
        return;
      }
      if (headOnly) {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', etag, 'x-branded-cache-key': manifest.cacheKey });
        res.end();
        return;
      }
      sendJson(res, 200, manifest, { etag, 'x-branded-cache-key': manifest.cacheKey });
    } catch (err) {
      sendBrandedError(res, err);
    }
  };

  router.add('GET', '/api/v1/branded-services/:slug/offline-manifest', (req, res, ctx) => handleOfflineManifest(req, res, ctx, false), { delivery: 'public-revalidate' });
  router.add('HEAD', '/api/v1/branded-services/:slug/offline-manifest', (req, res, ctx) => handleOfflineManifest(req, res, ctx, true), { delivery: 'public-revalidate' });

  const handlePublicAsset = async (req: IncomingMessage, res: ServerResponse, ctx: { params: Record<string, string> }, headOnly: boolean) => {
    if (!guardEnabled(res)) return;
    try {
      const asset = store.getPublicAsset(ctx.params.slug ?? '', ctx.params.assetId ?? '');
      if (matchesEtag(req.headers['if-none-match'], asset.etag)) {
        res.writeHead(304, { etag: asset.etag, 'x-branded-cache-key': asset.cacheKey });
        res.end();
        return;
      }
      res.writeHead(200, {
        'content-type': asset.mimeType,
        'content-length': String(asset.content.length),
        etag: asset.etag,
        'x-branded-cache-key': asset.cacheKey,
        'x-content-type-options': 'nosniff',
      });
      res.end(headOnly ? undefined : asset.content);
    } catch (err) {
      sendBrandedError(res, err);
    }
  };

  router.add('GET', '/api/v1/branded-services/:slug/assets/:assetId', (req, res, ctx) => handlePublicAsset(req, res, ctx, false), { delivery: 'public-revalidate' });
  router.add('HEAD', '/api/v1/branded-services/:slug/assets/:assetId', (req, res, ctx) => handlePublicAsset(req, res, ctx, true), { delivery: 'public-revalidate' });

  const handleReleasedList = async (_req: IncomingMessage, res: ServerResponse, ctx: { params: Record<string, string> }, headOnly: boolean) => {
    if (!guardEnabled(res)) return;
    try {
      const slug = ctx.params.slug ?? '';
      const released = store.listReleasedSubmissions(slug);
      if (headOnly) {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end();
        return;
      }
      sendJson(res, 200, { orgSlug: slug, released });
    } catch (err) {
      sendBrandedError(res, err);
    }
  };

  router.add('GET', '/api/v1/branded-services/:slug/released', (req, res, ctx) => handleReleasedList(req, res, ctx, false), { delivery: 'public-revalidate' });
  router.add('HEAD', '/api/v1/branded-services/:slug/released', (req, res, ctx) => handleReleasedList(req, res, ctx, true), { delivery: 'public-revalidate' });

  // ── Public opt-in submission intake & accessible status lookup ────────────

  router.add('POST', '/api/v1/branded-services/:slug/submissions', async (req, res, ctx) => {
    if (!guardEnabled(res)) return;
    try {
      const body = (await readJson(req, cfg.defaultMaxSubmissionBytes * 2)) as SubmissionInput;
      const receipt = store.submitPublicContribution(ctx.params.slug ?? '', body, clientKeyFrom(req));
      sendJson(res, 201, receipt, { 'cache-control': 'no-store' });
    } catch (err) {
      sendBrandedError(res, err);
    }
  });

  router.add('GET', '/api/v1/branded-services/:slug/submissions/status', async (req, res, ctx) => {
    if (!guardEnabled(res)) return;
    try {
      const headerToken = req.headers['x-submission-token'];
      const rawToken =
        (typeof headerToken === 'string' && headerToken.trim()) ||
        ctx.url.searchParams.get('token') ||
        '';
      const status = store.lookupSubmissionStatus(ctx.params.slug ?? '', rawToken);
      const httpStatus = status.status === 'expired' ? 410 : 200;
      sendJson(res, httpStatus, status, { 'cache-control': 'no-store' });
    } catch (err) {
      sendBrandedError(res, err);
    }
  }, { delivery: 'person-private' });

  // ── Recipient self-service & staff administration (NO donor creds needed) ─

  router.add('GET', '/api/v1/branded-services', async (req, res) => {
    if (!guardEnabled(res)) return;
    const rawToken = extractRecipientToken(req);
    if (rawToken) {
      const admin = store.authenticateRecipientAdmin(rawToken);
      if (!admin) return sendError(res, 401, 'INVALID_RECIPIENT_TOKEN', 'Recipient administrator credential is invalid or revoked.');
      return sendJson(res, 200, { organisations: store.listOrganisations(admin.orgSlug) }, { 'cache-control': 'no-store' });
    }
    const workAdmin = deps.currentWorkAdmin ? await deps.currentWorkAdmin(req) : null;
    if (!workAdmin || (workAdmin.role !== 'owner' && workAdmin.role !== 'admin')) {
      return sendError(res, 401, 'UNAUTHORIZED', 'Authentication is required to list branded services.');
    }
    sendJson(res, 200, { organisations: store.listOrganisations() }, { 'cache-control': 'no-store' });
  }, { delivery: 'person-private' });

  router.add('POST', '/api/v1/branded-services/organisations', async (req, res) => {
    if (!guardEnabled(res)) return;
    const workAdmin = deps.currentWorkAdmin ? await deps.currentWorkAdmin(req) : null;
    if (!workAdmin || (workAdmin.role !== 'owner' && workAdmin.role !== 'admin')) {
      return sendError(res, 403, 'FORBIDDEN', 'Only an instance owner or administrator may provision a new organisation.');
    }
    try {
      const body = (await readJson(req)) as OrganisationPackSource;
      const provisioned = store.provisionOrganisation(body, `work:${workAdmin.id}`);
      if (deps.audit) {
        await deps.audit(`user:${workAdmin.id}`, 'branded_service.provision', provisioned.orgSlug, {
          revision: provisioned.revision,
        });
      }
      sendJson(res, 201, provisioned, { 'cache-control': 'no-store' });
    } catch (err) {
      sendBrandedError(res, err);
    }
  });

  router.add('GET', '/api/v1/branded-services/:slug/admin/overview', async (req, res, ctx) => {
    if (!guardEnabled(res)) return;
    const slug = ctx.params.slug ?? '';
    const auth = await authorizeOrgAdmin(req, res, slug);
    if (!auth) return;
    try {
      sendJson(res, 200, store.getAdminOverview(slug), { 'cache-control': 'no-store' });
    } catch (err) {
      sendBrandedError(res, err);
    }
  }, { delivery: 'person-private' });

  router.add('PATCH', '/api/v1/branded-services/:slug/admin/branding', async (req, res, ctx) => {
    if (!guardEnabled(res)) return;
    const slug = ctx.params.slug ?? '';
    const auth = await authorizeOrgAdmin(req, res, slug);
    if (!auth) return;
    try {
      const body = (await readJson(req)) as Parameters<BrandedServicesStore['updateBrandingAndContact']>[1];
      const updated = store.updateBrandingAndContact(slug, body, auth.actor);
      sendJson(res, 200, { publicBundle: updated, donorCredentialsRequired: false }, { 'cache-control': 'no-store' });
    } catch (err) {
      sendBrandedError(res, err);
    }
  });

  router.add('POST', '/api/v1/branded-services/:slug/admin/assets/:assetId/revoke', async (req, res, ctx) => {
    if (!guardEnabled(res)) return;
    const slug = ctx.params.slug ?? '';
    const auth = await authorizeOrgAdmin(req, res, slug);
    if (!auth) return;
    try {
      const body = ((await readJson(req)) ?? {}) as { reason?: string };
      const updated = store.revokeBrandAsset(slug, ctx.params.assetId ?? '', auth.actor, body.reason);
      sendJson(res, 200, { publicBundle: updated }, { 'cache-control': 'no-store' });
    } catch (err) {
      sendBrandedError(res, err);
    }
  });

  router.add('PATCH', '/api/v1/branded-services/:slug/admin/intake', async (req, res, ctx) => {
    if (!guardEnabled(res)) return;
    const slug = ctx.params.slug ?? '';
    const auth = await authorizeOrgAdmin(req, res, slug);
    if (!auth) return;
    try {
      const body = (await readJson(req)) as { enabled?: boolean; pausedReason?: string | null };
      if (typeof body.enabled !== 'boolean') {
        return sendError(res, 400, 'INVALID_INTAKE', 'enabled must be true or false.');
      }
      const updated = store.setIntakeEnabled(slug, body.enabled, body.pausedReason ?? null, auth.actor);
      sendJson(res, 200, { publicBundle: updated }, { 'cache-control': 'no-store' });
    } catch (err) {
      sendBrandedError(res, err);
    }
  });

  router.add('GET', '/api/v1/branded-services/:slug/admin/submissions', async (req, res, ctx) => {
    if (!guardEnabled(res)) return;
    const slug = ctx.params.slug ?? '';
    const auth = await authorizeOrgAdmin(req, res, slug);
    if (!auth) return;
    try {
      sendJson(res, 200, { orgSlug: slug, submissions: store.listAdminSubmissions(slug) }, { 'cache-control': 'no-store' });
    } catch (err) {
      sendBrandedError(res, err);
    }
  }, { delivery: 'person-private' });

  router.add('POST', '/api/v1/branded-services/:slug/admin/submissions/:submissionId/review', async (req, res, ctx) => {
    if (!guardEnabled(res)) return;
    const slug = ctx.params.slug ?? '';
    const auth = await authorizeOrgAdmin(req, res, slug);
    if (!auth) return;
    try {
      const body = (await readJson(req)) as { decision?: string; note?: string };
      if (body.decision !== 'approve' && body.decision !== 'reject') {
        return sendError(res, 400, 'INVALID_DECISION', 'decision must be approve or reject.');
      }
      const reviewed = store.reviewSubmission(slug, ctx.params.submissionId ?? '', body.decision, body.note ?? '', auth.actor);
      sendJson(res, 200, { submission: reviewed }, { 'cache-control': 'no-store' });
    } catch (err) {
      sendBrandedError(res, err);
    }
  });

  router.add('GET', '/api/v1/branded-services/:slug/admin/audit', async (req, res, ctx) => {
    if (!guardEnabled(res)) return;
    const slug = ctx.params.slug ?? '';
    const auth = await authorizeOrgAdmin(req, res, slug);
    if (!auth) return;
    try {
      sendJson(res, 200, { orgSlug: slug, entries: store.listOrgAudit(slug) }, { 'cache-control': 'no-store' });
    } catch (err) {
      sendBrandedError(res, err);
    }
  }, { delivery: 'person-private' });

  router.add('GET', '/api/v1/branded-services/:slug/admin/support', async (req, res, ctx) => {
    if (!guardEnabled(res)) return;
    const slug = ctx.params.slug ?? '';
    const auth = await authorizeOrgAdmin(req, res, slug);
    if (!auth) return;
    try {
      sendJson(res, 200, store.getOrgSupportView(slug), { 'cache-control': 'no-store' });
    } catch (err) {
      sendBrandedError(res, err);
    }
  }, { delivery: 'person-private' });

  router.add('POST', '/api/v1/branded-services/:slug/admin/owner-transfer', async (req, res, ctx) => {
    if (!guardEnabled(res)) return;
    const slug = ctx.params.slug ?? '';
    const auth = await authorizeOrgAdmin(req, res, slug);
    if (!auth) return;
    try {
      const body = (await readJson(req)) as { newOwnerId: string; newOwnerName: string; deactivatePreviousOwner?: boolean };
      const result = store.transferOwnership(slug, body, auth.actor);
      sendJson(res, 200, result, { 'cache-control': 'no-store' });
    } catch (err) {
      sendBrandedError(res, err);
    }
  });

  router.add('POST', '/api/v1/branded-services/:slug/admin/rehearse/restore', async (req, res, ctx) => {
    if (!guardEnabled(res)) return;
    const slug = ctx.params.slug ?? '';
    const auth = await authorizeOrgAdmin(req, res, slug);
    if (!auth) return;
    try {
      const result = store.rehearseRestore(slug, auth.actor);
      sendJson(res, 200, result, { 'cache-control': 'no-store' });
    } catch (err) {
      sendBrandedError(res, err);
    }
  });

  router.add('GET', '/api/v1/branded-services/:slug/admin/export', async (req, res, ctx) => {
    if (!guardEnabled(res)) return;
    const slug = ctx.params.slug ?? '';
    const auth = await authorizeOrgAdmin(req, res, slug);
    if (!auth) return;
    try {
      const packet = store.exportOrganisationData(slug, auth.actor);
      sendJson(res, 200, packet, { 'cache-control': 'no-store' });
    } catch (err) {
      sendBrandedError(res, err);
    }
  }, { delivery: 'person-private' });

  router.add('POST', '/api/v1/branded-services/:slug/admin/rehearse/retirement', async (req, res, ctx) => {
    if (!guardEnabled(res)) return;
    const slug = ctx.params.slug ?? '';
    const auth = await authorizeOrgAdmin(req, res, slug);
    if (!auth) return;
    try {
      const body = ((await readJson(req)) ?? {}) as { execute?: boolean };
      const result = store.rehearseRetirement(slug, auth.actor, body.execute === true);
      sendJson(res, 200, result, { 'cache-control': 'no-store' });
    } catch (err) {
      sendBrandedError(res, err);
    }
  });

  return { store, enabled };
}
