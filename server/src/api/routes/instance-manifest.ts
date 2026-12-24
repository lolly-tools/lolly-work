/** The catalog public key and the instance manifest. */
import { cachePolicy } from '@lolly-tools/core/delivery-v1';
import type { BrandService } from '../../brand/service.ts';
import type { InstancePackMeta } from '../../catalog/instance-pack.ts';
import { CATALOG_PUBLIC_KEY_ROUTE, type CatalogSigning } from '../../catalog/signing.ts';
import type { InstanceConfig } from '../../config/instance.ts';
import type { AppDeps } from '../app.ts';
import { sendBytes } from '../file-delivery.ts';
import { createRouter, sendError, sendJson } from '../router.ts';
import { allowCrossOriginRead, pinnedEngineVersion, sendReadPreflight } from '../app-support.ts';

/** What these routes use from the rest of the app (api/app.ts puts it together). */
export interface InstanceManifestRoutesWiring {
  readonly router: ReturnType<typeof createRouter>;
  readonly catalogSigning: CatalogSigning | null;
  readonly config: InstanceConfig;
  readonly authProvider: () => { provider: 'oidc' | 'proxy' | 'password' | 'dev' | null; providerName: string | null; loginPath: string | null; };
  readonly deps: AppDeps;
  readonly idpProviders: () => Array<{ id: string; name: string; kind: 'oidc' | 'github' | 'password'; loginPath: string; }>;
  readonly brand: BrandService;
  readonly ensureConnectPack: () => Promise<void>;
  readonly offeredPack: () => Promise<{ blobId: string; meta: InstancePackMeta | null; derived: boolean; } | null>;
  readonly brandCard: (packUrl: string | null) => Promise<{ profile: string | null; label: string; version: string | null; checksum: string | null; locked: boolean; packUrl: string | null; sourceId: string; revision: string; } | null>;
}

export function registerInstanceManifestRoutes(wiring: InstanceManifestRoutesWiring) {
  const { router, catalogSigning, config, authProvider, deps, idpProviders, brand } = wiring;

  // ── the catalog public key (plan 324) ─────────────────────────────────────
  // A web app with the publisher's key built in refuses a catalog that key did not
  // sign, and this server signs each person's filtered catalog with its own key.
  // The web app this server hosts at `/` reads this route from that same origin and
  // accepts the key only for envelopes carrying its keyId. A web app on another
  // origin, and the desktop and mobile apps, never take a key from here, so trust
  // stays with whoever serves the web app's own code. Public, with no CORS: the
  // half served is public, and only a same-origin reader acts on the answer.
  // Without a key the route answers 404, as a server without this route does; a
  // key that does not load answers 503, like the signature route, and the error
  // never quotes the material.
  router.add('GET', CATALOG_PUBLIC_KEY_ROUTE, async (req, res) => {
    if (!catalogSigning) return sendError(res, 404, 'CATALOG_SIGNING_OFF', 'this instance does not sign its catalog');
    let document: Buffer;
    try { document = await catalogSigning.publicKeyDocument(); }
    catch { return sendError(res, 503, 'CATALOG_SIGNING_UNAVAILABLE', 'the catalog signing key could not be loaded; see the server log'); }
    sendBytes(req, res, document, { contentType: 'application/json; charset=utf-8',
      headers: { 'cache-control': cachePolicy('public-revalidate').cacheControl, 'x-content-type-options': 'nosniff' } });
  }, { delivery: 'public-revalidate' });

  // ── instance manifest (plans/34 wave 1a) ──────────────────────────────────
  // The card a fresh app-store shell reads before anyone signs in: what this
  // deployment is, how sign-in works, and what surfaces it serves. A downloaded
  // client owns nothing org-shaped until it connects, so this is deliberately
  // unauthenticated - and deliberately narrow: no secrets, no user data, no
  // policy beyond the access mode that /api/auth/config already states. Rate
  // limited with the auth bucket (see observability/rate-limit.ts).
  //
  // Readable from any origin (OSS plans/186 section 3.6): a person on the open
  // source client, on lolly.tools or in a desktop shell, adds this deployment's
  // design system by pasting its URL, and their browser reads this card first.
  // Nothing here is per-user or secret, so the wildcard states what the route
  // already is rather than opening anything new.
  router.add('GET', '/api/v1/instance', async (_req, res) => {
    allowCrossOriginRead(res);
    await wiring.ensureConnectPack();
    const packHosted = await wiring.offeredPack();
    const packUrl = packHosted ? `${config.instance.baseUrl}/connect/pack.lolly` : null;
    sendJson(res, 200, {
      name: config.instance.name,
      accessMode: config.policy.defaultAccessMode,
      ...authProvider(),
      // The vendored contract version this deploy serves tools against - what a
      // client compares its own engine to, and the fixed point fleet drift is
      // measured from.
      engineVersion: pinnedEngineVersion(),
      // Serverless deployments have no live gateway.
      capabilities: { catalog: true, collab: deps.liveCollab !== false, submit: true, scim: true },
      providers: idpProviders(),
      // Which brand this deployment hosts, and whether it has moved since a
      // client last looked (OSS plans/186 section 7). Always present, null when
      // the pack ships no tokens asset.
      brand: await wiring.brandCard(packUrl),
      branding: { revision: brand.current()!.revision, sourceId: brand.current()!.source.id },
      // Present only while a pack is hosted (plans/34 wave 2). The URL itself
      // may still ask for a session on a gated instance.
      ...(packUrl ? { connect: { packUrl } } : {}),
    });
  });

  // The preflight for the read above. A plain cross-origin GET needs none, but
  // a client that sends `If-None-Match` (the pack revalidation next door) does,
  // and one answer for both paths is simpler than two rules.
  router.add('OPTIONS', '/api/v1/instance', (_req, res) => sendReadPreflight(res));
}
