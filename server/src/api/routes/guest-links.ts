/** Guest links opened in a browser. */
import { cachePolicy } from '@lolly-tools/core/delivery-v1';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { type JoinLinks, openTool, toolDestination } from '../../access/join-links.ts';
import type { AuditEvent } from '../../audit/chain.ts';
import { type InstanceConfig, type Secrets, linkKeys } from '../../config/instance.ts';
import { credentialActive } from '../../iam/credential-expiry.ts';
import { guestActor, mintGuestCookie } from '../../iam/sessions.ts';
import { verifyPassword } from '../../lib/crypto.ts';
import { requestFields } from '../../links/design-fields.ts';
import { requestTitle } from '../../links/field-form.ts';
import { fieldGuestPath } from '../../links/field-routes.ts';
import { type LinkEnd, guestLandingHtml, linkEndHtml } from '../../links/guest-page.ts';
import { createLinkPasswordAttempts } from '../../links/password-attempts.ts';
import { type LinkRecord, checkLink, linkResourceSelectors } from '../../links/sign.ts';
import { clientIp } from '../../observability/rate-limit.ts';
import { toolVisibleWithGrants } from '../../policy/overlay.ts';
import { effectivePartner, tokenHeld } from '../../programmes/hold.ts';
import { isProgrammeScoped } from '../../programmes/types.ts';
import { nameWithoutEmail } from '../../projects/sharing.ts';
import { type Role, evaluate } from '../../rbac/evaluate.ts';
import type { LoadedSigner } from '../../render/c2pa-signer.ts';
import { loadEngine } from '../../render/contract.ts';
import { type RenderDeps, RenderError, type RenderOutput, type RenderRequest } from '../../render/pipeline.ts';
import type { ProvenanceDoc, ProvenanceIngredient } from '../../render/provenance.ts';
import type { WorkerConfig } from '../../render/worker-client.ts';
import type { Store, UserRecord } from '../../store/types.ts';
import { INERT_BYTE_HEADERS, matchesEtag } from '../file-delivery.ts';
import { createRouter, sendError, sendJson, setDeliveryClass } from '../router.ts';
import { OPEN_LINK_OWN_PARAMS, QUERY_CREDENTIAL_DEPRECATION } from '../app-support.ts';

/** What these routes use from the rest of the app (api/app.ts puts it together). */
export interface GuestLinkRoutesWiring {
  readonly passwordPageHeaders: { 'content-type': string; 'cache-control': string; 'x-content-type-options': string; 'referrer-policy': string; 'content-security-policy': string; };
  readonly store: Store;
  readonly config: InstanceConfig;
  readonly authProvider: () => { provider: 'oidc' | 'proxy' | 'password' | 'dev' | null; providerName: string | null; loginPath: string | null; };
  readonly linkAccessOk: (req: IncomingMessage, link: LinkRecord) => boolean;
  readonly readSignInBody: (req: IncomingMessage) => Promise<{ json: boolean; get: (k: string) => string; } | null>;
  readonly linkPasswordAttempts: ReturnType<typeof createLinkPasswordAttempts>;
  readonly appendSetCookie: (res: ServerResponse, cookie: string) => void;
  readonly linkAccessCookie: (link: LinkRecord) => string;
  readonly secrets: Secrets;
  readonly secure: boolean;
  readonly audit: (actor: string, action: string, subject: string, payload?: Record<string, unknown>) => Promise<AuditEvent>;
  readonly router: ReturnType<typeof createRouter>;
  readonly linkVerify: ReturnType<typeof linkKeys>;
  readonly admitLinkRecipient: (req: IncomingMessage, res: ServerResponse, link: LinkRecord) => Promise<boolean>;
  readonly sendLinkPasswordPage: (res: ServerResponse, status: number, link: LinkRecord, url: URL, error?: string) => void;
  readonly linkFormPath: (link: LinkRecord, url: URL) => string;
  readonly renderTool: (deps: RenderDeps, req: RenderRequest, submitter?: UserRecord | null | undefined) => Promise<RenderOutput>;
  readonly instanceCatalogVersion: () => Promise<string>;
  readonly renderWorker: WorkerConfig | undefined;
  readonly getC2paSigner: () => Promise<LoadedSigner | null>;
  readonly serveLinkedCollection: (req: IncomingMessage, res: ServerResponse, link: LinkRecord, url: URL) => Promise<void>;
  readonly serveLinkedAsset: (req: IncomingMessage, res: ServerResponse, link: LinkRecord) => Promise<void>;
  readonly programmeMakerStillSees: (link: LinkRecord, check: (maker: UserRecord) => Promise<boolean>) => Promise<boolean>;
  readonly resolveProvenance: (refs: string[], scopedGroups?: string[]) => Promise<ProvenanceIngredient[]>;
  readonly memberOf: (req: IncomingMessage) => Promise<UserRecord | null>;
  readonly joinLinks: Pick<JoinLinks, 'guestPart'>;
  readonly provenanceHeader: (doc: ProvenanceDoc | undefined) => Record<string, string>;
}

export function registerGuestLinkRoutes(wiring: GuestLinkRoutesWiring) {
  const { passwordPageHeaders, store, config, authProvider, linkAccessOk, readSignInBody, linkPasswordAttempts, appendSetCookie, linkAccessCookie, secrets, secure, audit, router, linkVerify, admitLinkRecipient, sendLinkPasswordPage, linkFormPath, renderTool, instanceCatalogVersion, renderWorker, getC2paSigner } = wiring;

  // ── Guest links in a browser (plan 320 J1, plan 75 J8) ──────────────────────
  // A browser gets pages: a guest link's landing, and a page saying why a link
  // cannot open. Anything else (an API client, the CLI) keeps the JSON answers.
  const wantsHtml = (req: IncomingMessage): boolean => /\btext\/html\b/.test(String(req.headers.accept ?? ''));
  const linkPageHeaders = { ...passwordPageHeaders, 'x-robots-tag': 'noindex, nofollow' };
  /** The member who made a link, by name only, never by address. */
  const linkMakerName = async (link: LinkRecord): Promise<string | null> => {
    const maker = await store.getUser(link.createdBy);
    return maker && !maker.disabledAt ? nameWithoutEmail(maker) : null;
  };
  /** Whether the account that made a link is still enabled. A link made by a
   *  disabled account stops serving (plans/82 fault D): disabling a person ends
   *  their sessions, and a bearer link they made must not keep handing out what
   *  they could see. Re-enabling them restores it. A link made by a service
   *  token follows the credential instead of an account row. */
  const linkMakerEnabled = async (link: LinkRecord): Promise<boolean> => {
    const maker = await store.getUser(link.createdBy);
    if (!maker && link.createdBy.startsWith('svc_')) {
      const token = await store.getApiToken(link.createdBy.slice(4));
      return !!token && credentialActive(token, config.policy.serviceTokens.allowLegacyUnbounded) && !await tokenHeld(store, token);
    }
    return !maker?.disabledAt && (!maker || !!await effectivePartner(store, maker));
  };
  /** A link that cannot open: a page for a browser, the usual JSON otherwise. */
  const sendLinkEnd = async (req: IncomingMessage, res: ServerResponse, status: number, code: string, message: string, end: LinkEnd, link?: LinkRecord): Promise<void> => {
    if (!wantsHtml(req)) return sendError(res, status, code, message);
    res.writeHead(status, linkPageHeaders);
    res.end(linkEndHtml(end, { workspace: config.instance.name, inviter: link ? await linkMakerName(link) : null }));
  };
  /** Whether a guest link can let anyone in now: the same standing principalOf
   *  asks of every guest request, asked before anyone joins. */
  const guestStanding = async (link: LinkRecord): Promise<'ok' | 'guests-off' | 'inviter'> => {
    if (!config.policy.guestLinks.enabled) return 'guests-off';
    const inviter = await effectivePartner(store, await store.getUser(link.createdBy));
    return inviter && !inviter.disabledAt && evaluate({ userId: inviter.id, groups: inviter.groups, role: inviter.role as Role },
      'link.create-guest', linkResourceSelectors(link.target), await store.listGrants()) ? 'ok' : 'inviter';
  };
  /** The tool's own name from the pack, for the landing's heading. */
  const toolNameOf = async (toolId: string | undefined): Promise<string | null> => {
    if (!toolId || !/^[a-z0-9][a-z0-9-]*$/.test(toolId)) return null;
    try {
      const manifest = JSON.parse(await readFile(join(config.instance.pack, 'tools', toolId, 'tool.json'), 'utf8')) as { name?: unknown };
      return typeof manifest.name === 'string' && manifest.name.trim() ? manifest.name.trim() : null;
    } catch { return null; }
  };
  /** Sender preview and paste-ready plain-text message without confidential values or passwords. */
  const describeLinkInvitation = async (link: LinkRecord, fullUrl: string, sender: UserRecord): Promise<{
    outcome: string;
    firstScreen: string;
    recipientSummary: string;
    message: string;
  }> => {
    const senderName = nameWithoutEmail(sender);
    const toolLabel = (await toolNameOf(link.target.toolId)) ?? link.target.toolId ?? config.instance.name;
    const session = link.target.sessionId ? await store.getSession(link.target.sessionId) : undefined;
    const docTitle = session && !session.deletedAt ? requestTitle(session) : null;
    const pwNote = link.pwHash ? ' Share the password separately.' : '';
    if (link.kind === 'guest-edit' && link.target.fieldRequest) {
      const fields = session ? await requestFields(session.inputs, link.target.fieldRequest).catch(() => []) : [];
      const names = fields.map((f) => f.input.label || f.id);
      const list = names.length ? new Intl.ListFormat('en', { type: 'conjunction' }).format(names) : 'the requested fields';
      const item = docTitle ?? toolLabel;
      if (link.target.fieldRequest.mode === 'review') {
        return {
          outcome: 'review-fields',
          firstScreen: `Guest invitation page, then a scoped form for ${list} on ${item}.`,
          recipientSummary: `${senderName} reviews submitted changes before the master document updates.${pwNote}`,
          message: `Update ${list} for ${item}. ${senderName} will review your changes before updating the master document.\n${fullUrl}`,
        };
      }
      return {
        outcome: 'edit-fields-live',
        firstScreen: `Guest invitation page, then a scoped form for ${list} on ${item}.`,
        recipientSummary: `Submitted changes update ${item} directly.${pwNote}`,
        message: `Update ${list} for ${item}. Saving updates the shared document directly.\n${fullUrl}`,
      };
    }
    if (link.kind === 'guest-edit' && link.target.sessionId) {
      const item = docTitle ?? 'the shared session';
      return {
        outcome: 'collaborate-session',
        firstScreen: `Guest invitation page, then ${item} in ${toolLabel}.`,
        recipientSummary: `Recipient opens ${item} directly as a time-boxed guest.${pwNote}`,
        message: `Open ${item} as a guest in ${config.instance.name}.\n${fullUrl}`,
      };
    }
    if (link.kind === 'guest-edit') {
      const preset = Object.keys(link.target.params ?? {}).length > 0;
      const copy = preset ? `a copy of ${toolLabel} with the shared settings` : `a blank copy of ${toolLabel}`;
      return {
        outcome: 'use-tool',
        firstScreen: `Guest invitation page, then ${copy}.`,
        recipientSummary: `Recipient opens ${copy}; their changes stay on their device.${pwNote}`,
        message: link.target.joinLinkId
          ? `Use ${toolLabel} in ${config.instance.name}. Create an account to keep your work, or open it as a guest.\n${fullUrl}`
          : `Use ${toolLabel} as a guest in ${config.instance.name}. No account needed, and your changes stay on your device.\n${fullUrl}`,
      };
    }
    if (link.target.collectionId) {
      const dl = link.kind === 'download';
      return {
        outcome: dl ? 'download-collection' : 'view-collection',
        firstScreen: 'Shared collection page with approved files.',
        recipientSummary: `Read-only access to the approved collection items.${pwNote}`,
        message: `${dl ? 'Download' : 'View'} the shared collection from ${config.instance.name}.\n${fullUrl}`,
      };
    }
    if (link.target.assetId) {
      const dl = link.kind === 'download';
      return {
        outcome: dl ? 'download-file' : 'view-file',
        firstScreen: dl ? 'Direct file download.' : 'Shared file view.',
        recipientSummary: `Read-only file delivery; workspace files do not change.${pwNote}`,
        message: `${dl ? 'Download' : 'View'} the shared file from ${config.instance.name}.\n${fullUrl}`,
      };
    }
    const dl = link.kind === 'download';
    return {
      outcome: link.target.open ? 'render-with-params' : (dl ? 'download-render' : 'view-render'),
      firstScreen: dl ? `Direct download from ${toolLabel}.` : `Rendered output from ${toolLabel}.`,
      recipientSummary: `Read-only rendered output; saved workspace sessions do not change.${pwNote}`,
      message: `${dl ? 'Download' : 'View'} ${toolLabel} from ${config.instance.name}.\n${fullUrl}`,
    };
  };
  /** Where a guest goes after joining: the field form, the shared session, or
   *  the link's tool in the app with the inputs the link was made with. */
  const guestDestination = (link: LinkRecord): string => {
    if (link.target.fieldRequest) return fieldGuestPath(link.id);
    const app = config.instance.appUrl?.replace(/\/+$/, '') ?? '';
    if (!link.target.sessionId) return link.target.toolId ? toolDestination(config, { toolId: link.target.toolId, params: link.target.params }) : `${app}/`;
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(link.target.params ?? {})) {
      if (v == null) continue;
      q.set(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
    }
    const query = q.toString();
    return `${app}/#/team/${encodeURIComponent(link.target.sessionId)}${query ? `?${query}` : ''}`;
  };
  const sendGuestLanding = async (req: IncomingMessage, res: ServerResponse, status: number, link: LinkRecord, url: URL, opts: { error?: string; name?: string } = {}): Promise<void> => {
    const back = `/l/${link.id}?s=${encodeURIComponent(url.searchParams.get('s') ?? '')}`;
    const login = authProvider().loginPath;
    const session = link.target.sessionId ? await store.getSession(link.target.sessionId) : undefined;
    const documentTitle = session && !session.deletedAt ? requestTitle(session) : null;
    const accounts = link.target.joinLinkId ? await wiring.joinLinks.guestPart(req, link.target.joinLinkId, back) : null;
    if (accounts) appendSetCookie(res, accounts.cookie);
    res.writeHead(status, linkPageHeaders);
    res.end(guestLandingHtml({
      ...(accounts ? { accounts: accounts.html } : {}),
      workspace: config.instance.name,
      inviter: await linkMakerName(link),
      tool: await toolNameOf(link.target.toolId),
      documentTitle,
      fieldMode: link.target.fieldRequest?.mode,
      expiresAt: new Date(link.exp * 1000).toISOString(),
      now: Date.now(),
      action: back,
      password: !!link.pwHash && !linkAccessOk(req, link),
      signInHref: login ? `${login}?returnTo=${encodeURIComponent(back)}` : null,
      ...opts,
    }));
  };
  /** Join as a guest: the landing's POST. The guest cookie and the audit entry
   *  happen here and only here for a browser, so fetching the link (a chat
   *  preview, a mail scanner) admits nobody. */
  const joinAsGuest = async (req: IncomingMessage, res: ServerResponse, link: LinkRecord, url: URL, body: NonNullable<Awaited<ReturnType<typeof readSignInBody>>>): Promise<void> => {
    const standing = await guestStanding(link);
    if (standing !== 'ok') return sendLinkEnd(req, res, 403, 'GUEST_LINK_UNAVAILABLE', 'this guest link cannot admit anyone', standing, link);
    const name = (body.get('name') ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim().slice(0, 60);
    // A link that also makes accounts asks for its password first, on the page
    // every other link uses, so both ways in come after it.
    const again = async (status: number, error: string): Promise<void> => link.target.joinLinkId && link.pwHash && !linkAccessOk(req, link)
      ? sendLinkPasswordPage(res, status, link, url, error) : sendGuestLanding(req, res, status, link, url, { error, name });
    if (link.pwHash && !linkAccessOk(req, link)) {
      const client = clientIp(req, config.rateLimit.trustedProxyHops);
      const retryAfter = linkPasswordAttempts.retryAfter(link.id, client);
      if (retryAfter) {
        res.setHeader('retry-after', String(retryAfter));
        return sendLinkEnd(req, res, 429, 'PASSWORD_LOCKED', 'too many wrong passwords from this client - try again later', 'locked', link);
      }
      const password = body.get('password');
      if (!password) return again(400, 'Enter the password.');
      if (!(await verifyPassword(password, link.pwHash))) {
        linkPasswordAttempts.miss(link.id, client);
        return again(401, 'That password does not open this link.');
      }
      linkPasswordAttempts.clear(link.id, client);
      appendSetCookie(res, linkAccessCookie(link));
      if (link.target.joinLinkId) {
        res.writeHead(303, { location: linkFormPath(link, url), 'cache-control': 'no-store', 'referrer-policy': 'strict-origin' });
        return void res.end();
      }
    }
    const guestName = name || 'Guest';
    const ttlSec = Math.max(60, link.exp - Math.floor(Date.now() / 1000));
    appendSetCookie(res, mintGuestCookie(
      {
        linkId: link.id, toolId: link.target.toolId ?? '', inviter: link.createdBy, name: guestName,
        ...(link.target.sessionId ? { sessionRef: link.target.sessionId } : {}),
      },
      secrets.session, secure, ttlSec,
    ));
    await audit(guestActor(link.id), 'guest.admit', `link:${link.id}`, { name: guestName });
    res.writeHead(303, { location: guestDestination(link), 'cache-control': 'no-store', 'referrer-policy': 'strict-origin' });
    res.end();
  };
  // `?pw=` still opens a link for one more release (plan 80 E0b; refusing it
  // waits on decision D11). Each link is reported once per process.
  const passwordQueryWarned = new Set<string>();
  const warnPasswordQuery = (linkId: string): void => {
    if (passwordQueryWarned.has(linkId)) return;
    if (passwordQueryWarned.size >= 1000) passwordQueryWarned.clear();
    passwordQueryWarned.add(linkId);
    console.warn(`[lolly-work] WARNING - link ${linkId} was opened with ?pw=, which puts its password in the URL. That still works until the next release. Open the link without ?pw= and enter the password on its page, or POST it to the link (docs/sharing.md).`);
  };

  router.add('POST', '/l/:id', async (req, res, ctx) => {
    const link = await store.getLink(ctx.params.id as string);
    if (!link || link.kind === 'project-invite') return sendLinkEnd(req, res, 404, 'NOT_FOUND', 'no such link', 'not-found');
    const status = checkLink(link, ctx.url.searchParams.get('s') ?? '', linkVerify, { passwordOk: true });
    if (status === 'bad-signature') return sendLinkEnd(req, res, 403, 'BAD_SIGNATURE', 'link signature invalid', 'not-found');
    if (status === 'expired') return sendLinkEnd(req, res, 410, 'LINK_EXPIRED', 'this link has expired', 'ended', link);
    if (status === 'revoked') return sendLinkEnd(req, res, 410, 'LINK_REVOKED', 'this link was revoked', 'turned-off', link);
    if (link.kind !== 'guest-edit' && !await linkMakerEnabled(link)) return sendLinkEnd(req, res, 410, 'LINK_MAKER_DISABLED', 'the person who made this link no longer has access', 'maker');
    if (!await admitLinkRecipient(req, res, link)) return;
    let body: Awaited<ReturnType<typeof readSignInBody>>;
    try { body = await readSignInBody(req); }
    catch (e) {
      return (e as { status?: number }).status === 413
        ? sendError(res, 413, 'PAYLOAD_TOO_LARGE', 'the password form is too large')
        : sendError(res, 400, 'INVALID_INPUT', 'the request body could not be read');
    }
    if (!body) return sendError(res, 415, 'UNSUPPORTED_MEDIA_TYPE', 'send the password as a form or as JSON');
    const json = body.json;
    // The guest landing's form: join here, then go into the app.
    if (link.kind === 'guest-edit' && !json) return joinAsGuest(req, res, link, ctx.url, body);
    // A form gets the page again with the reason; an API caller gets JSON.
    const fail = (code: number, errorCode: string, message: string, sentence: string): void =>
      json ? sendError(res, code, errorCode, message) : sendLinkPasswordPage(res, code, link, ctx.url, sentence);
    if (link.pwHash) {
      const client = clientIp(req, config.rateLimit.trustedProxyHops);
      const retryAfter = linkPasswordAttempts.retryAfter(link.id, client);
      if (retryAfter) {
        res.setHeader('retry-after', String(retryAfter));
        return fail(429, 'PASSWORD_LOCKED', 'too many wrong passwords from this client - try again later',
          'Too many wrong passwords were tried from your network. Wait 15 minutes, then try again.');
      }
      const password = body.get('password');
      if (!password) return fail(400, 'INVALID_INPUT', 'password is required', 'Enter the password.');
      if (!(await verifyPassword(password, link.pwHash))) {
        linkPasswordAttempts.miss(link.id, client);
        return fail(401, 'PASSWORD_INCORRECT', 'that password does not open this link', 'That password does not open this link.');
      }
      linkPasswordAttempts.clear(link.id, client);
      appendSetCookie(res, linkAccessCookie(link));
    }
    if (json) return sendJson(res, 200, { ok: true });
    res.writeHead(303, { location: linkFormPath(link, ctx.url) });
    res.end();
  });

  // Link resolver. Guest-edit admits a guest principal; other kinds return
  // target info (the render plane will stream bytes here once it is built).
  router.add('GET', '/l/:id', async (req, res, ctx) => {
    const link = await store.getLink(ctx.params.id as string);
    if (!link) return sendLinkEnd(req, res, 404, 'NOT_FOUND', 'no such link', 'not-found');
    if (link.kind === 'project-invite') return sendError(res, 404, 'NOT_FOUND', 'open the project invitation address');
    const sig = ctx.url.searchParams.get('s') ?? '';
    const pw = ctx.url.searchParams.get('pw');
    const initialStatus = checkLink(link, sig, linkVerify, { passwordOk: true });
    if (initialStatus === 'bad-signature') return sendLinkEnd(req, res, 403, 'BAD_SIGNATURE', 'link signature invalid', 'not-found');
    if (initialStatus === 'expired') return sendLinkEnd(req, res, 410, 'LINK_EXPIRED', 'this link has expired', 'ended', link);
    if (initialStatus === 'revoked') return sendLinkEnd(req, res, 410, 'LINK_REVOKED', 'this link was revoked', 'turned-off', link);
    // A browser opening a guest link gets its landing, which asks for a name
    // (and the password, when the link has one) and joins on the POST. The GET
    // admits nobody. An API client keeps the JSON admission below.
    if (link.kind === 'guest-edit' && wantsHtml(req)) {
      const standing = await guestStanding(link);
      if (standing !== 'ok') return sendLinkEnd(req, res, 403, 'GUEST_LINK_UNAVAILABLE', 'this guest link cannot admit anyone', standing, link);
      if (link.pwHash && !linkAccessOk(req, link)) {
        const retryAfter = linkPasswordAttempts.retryAfter(link.id, clientIp(req, config.rateLimit.trustedProxyHops));
        if (retryAfter) {
          res.setHeader('retry-after', String(retryAfter));
          return sendLinkEnd(req, res, 429, 'PASSWORD_LOCKED', 'too many wrong passwords from this client - try again later', 'locked', link);
        }
      }
      if (link.target.joinLinkId) {
        if (link.pwHash && !linkAccessOk(req, link)) return sendLinkPasswordPage(res, 401, link, ctx.url);
        // Someone with an account, perhaps made a moment ago from this page,
        // goes on to the tool as themselves.
        if (await wiring.memberOf(req)) {
          return openTool(res, config, guestDestination(link), await toolNameOf(link.target.toolId) ?? config.instance.name);
        }
      }
      const chosen = ctx.url.searchParams.get('name');
      return sendGuestLanding(req, res, 200, link, ctx.url, chosen ? { name: chosen.slice(0, 60) } : {});
    }
    let passwordOk = true;
    let grantAccess = false;
    if (link.pwHash) {
      if (pw !== null) {
        res.setHeader('deprecation', QUERY_CREDENTIAL_DEPRECATION);
        warnPasswordQuery(link.id);
      }
      passwordOk = linkAccessOk(req, link);
      if (!passwordOk) {
        const client = clientIp(req, config.rateLimit.trustedProxyHops);
        const retryAfter = linkPasswordAttempts.retryAfter(link.id, client);
        if (retryAfter) {
          res.setHeader('retry-after', String(retryAfter));
          return sendLinkEnd(req, res, 429, 'PASSWORD_LOCKED', 'too many wrong passwords from this client - try again later', 'locked', link);
        }
        passwordOk = pw !== null && (await verifyPassword(pw, link.pwHash));
        if (pw !== null && !passwordOk) {
          linkPasswordAttempts.miss(link.id, client);
        } else if (passwordOk) {
          linkPasswordAttempts.clear(link.id, client);
          // The old query form swaps itself for the cookie, so the page's own
          // links work without the password in them.
          grantAccess = true;
        }
      }
    }
    const status = checkLink(link, sig, linkVerify, { passwordOk });
    if (status === 'bad-signature') return sendLinkEnd(req, res, 403, 'BAD_SIGNATURE', 'link signature invalid', 'not-found');
    if (status === 'expired') return sendLinkEnd(req, res, 410, 'LINK_EXPIRED', 'this link has expired', 'ended', link);
    if (status === 'revoked') return sendLinkEnd(req, res, 410, 'LINK_REVOKED', 'this link was revoked', 'turned-off', link);
    if (link.kind !== 'guest-edit' && !await linkMakerEnabled(link)) return sendLinkEnd(req, res, 410, 'LINK_MAKER_DISABLED', 'the person who made this link no longer has access', 'maker');
    if (!await admitLinkRecipient(req, res, link)) return;
    if (status === 'password-required') {
      if (/\btext\/html\b/.test(String(req.headers.accept ?? ''))) {
        return sendLinkPasswordPage(res, 401, link, ctx.url, pw === null ? undefined : 'That password does not open this link.');
      }
      return sendError(res, 401, 'PASSWORD_REQUIRED', 'this link needs its password');
    }
    if (link.kind === 'guest-edit') {
      const name = (ctx.url.searchParams.get('name') ?? 'Guest').slice(0, 60);
      const ttlSec = Math.max(60, link.exp - Math.floor(Date.now() / 1000));
      const cookie = mintGuestCookie(
        {
          linkId: link.id, toolId: link.target.toolId ?? '', inviter: link.createdBy, name,
          ...(link.target.sessionId ? { sessionRef: link.target.sessionId } : {}),
        },
        secrets.session, secure, ttlSec,
      );
      await audit(guestActor(link.id), 'guest.admit', `link:${link.id}`, { name });
      res.writeHead(200, { 'set-cookie': cookie, 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ kind: 'guest-edit', toolId: link.target.toolId, sessionRef: link.target.sessionId ?? null, guest: name }));
      return;
    }
    if (grantAccess) appendSetCookie(res, linkAccessCookie(link));
    // A password link stays person-private: the cookie, not the URL, opens it,
    // so no cache may answer that URL for someone else.
    if (!link.pwHash && link.target.audience?.mode !== 'restricted') setDeliveryClass(res, 'link', { boundedAgeSec: Math.max(0, Math.min(300, link.exp - Math.floor(Date.now() / 1000))) });
    // A collection target is a LIST of assets (plans/31 §5) - its own listing
    // page, one member's bytes, or the zip-all, all through this one signature.
    if (link.target.collectionId) return wiring.serveLinkedCollection(req, res, link, ctx.url);
    // A catalog asset target streams the asset's own bytes instead of a render
    // (plans/31 §2 1b). Lifecycle is re-resolved in there, on the same gate the
    // feed and the /catalog/* blob routes ask.
    if (link.target.assetId) return wiring.serveLinkedAsset(req, res, link);
    // share / embed / download - render the BAKED stored target to bytes. The
    // signature IS the authorization (no session needed), so params are trusted
    // exactly as minted and the caller's query is ignored (bar the password gate
    // above). Each request still rechecks the live link before private caching.
    const toolId = link.target.toolId;
    if (!toolId) return sendError(res, 400, 'UNRENDERABLE_TARGET', 'this link has no tool to render');
    if (!await wiring.programmeMakerStillSees(link, async (maker) => toolVisibleWithGrants((await store.listOverlays()).get(toolId), toolId,
      { userId: maker.id, groups: maker.groups, role: maker.role }, await store.listGrants()))) {
      return sendError(res, 410, 'LINK_MAKER_NO_ACCESS', 'the person who made this link no longer has this tool');
    }
    let fmt = (link.target.format || 'svg').toLowerCase();
    let q = new URLSearchParams();
    for (const [k, v] of Object.entries(link.target.params ?? {})) {
      if (v == null) continue;
      q.set(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
    }
    // An open link lays the recipient's params over the baked ones, so each new
    // set renders a new asset; renderTool still applies the tool's policy. A
    // packed z= is unpacked first, or its state would win over theirs.
    if (link.target.open) {
      if (q.has('z')) q = new URLSearchParams(await (await loadEngine()).expandQuery(q.toString()));
      for (const [k, v] of ctx.url.searchParams) {
        if (OPEN_LINK_OWN_PARAMS.has(k)) continue;
        if (k === 'format') fmt = v.toLowerCase();
        else q.set(k, v);
      }
    }
    // A link a partner made draws only what that partner may draw now (plans/82
    // M4): their programme scope and licence permissions, read again on every
    // fetch, so a withdrawn choice or mark reaches a live link.
    const linkMaker = await effectivePartner(store, await store.getUser(link.createdBy));
    const assetScope = linkMaker && isProgrammeScoped(linkMaker.groups, linkMaker.role)
      ? { groups: linkMaker.groups, ...(linkMaker.role ? { role: linkMaker.role } : {}) } : undefined;
    try {
      const result = await renderTool({ config, resolveProvenance: wiring.resolveProvenance, instanceCatalogVersion, worker: renderWorker, signer: await getC2paSigner() }, {
        toolId, format: fmt, query: q.toString(),
        principal: null, profile: {}, overlays: await store.listOverlays(), ...(assetScope ? { assetScope } : {}),
      });
      const etag = `W/"r-${result.cacheKey.slice(0, 16)}"`;
      if (result.evidence?.brandRules || result.watermarkNote) setDeliveryClass(res, 'person-private');
      if (!result.evidence?.brandRules && !result.watermarkNote && matchesEtag(req.headers['if-none-match'], etag)) {
        res.writeHead(304, { ...INERT_BYTE_HEADERS, etag });
        res.end();
        return;
      }
      const headers: Record<string, string> = {
        ...INERT_BYTE_HEADERS, 'content-type': result.mime, etag, 'cache-control': link.target.audience?.mode === 'restricted' || link.pwHash || result.evidence?.brandRules || result.watermarkNote ? 'private, no-store' : cachePolicy('link', { boundedAgeSec: Math.max(0, Math.min(300, link.exp - Math.floor(Date.now() / 1000))) }).cacheControl,
        'x-lolly-brand-check': result.evidence?.brandRules?.disposition ?? 'not-requested',
        ...(result.watermarkNote ? { 'x-lolly-watermark': result.watermarkNote } : {}),
        ...wiring.provenanceHeader(result.provenance),
      };
      if (link.kind === 'download') headers['content-disposition'] = `attachment; filename="${toolId}${result.evidence?.brandRules?.disposition === 'draft' ? '-DRAFT' : ''}.${fmt}"`;
      res.writeHead(200, headers);
      res.end(Buffer.from(result.bytes));
    } catch (err) {
      if (err instanceof RenderError) {
        if (err.retryAfter !== undefined) res.setHeader('retry-after', String(err.retryAfter));
        return sendError(res, err.status, err.code, err.message, err.details);
      }
      throw err;
    }
  });
  return { wantsHtml, describeLinkInvitation, linkPageHeaders, toolNameOf };
}
