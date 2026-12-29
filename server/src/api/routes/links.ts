/** The inbox and signed links. */
import type { JoinLinks } from '../../access/join-links.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AuditEvent, AuditEventBody } from '../../audit/chain.ts';
import type { CollectionRecord } from '../../catalog/collections.ts';
import type { AssetIndexEntry } from '../../catalog/lifecycle.ts';
import { loadRightsEngine, rightsAnswer } from '../../catalog/rights.ts';
import { type InstanceConfig, type Secrets, linkKeys } from '../../config/instance.ts';
import { parseClientHeader } from '../../fleet/client-header.ts';
import { parseCookies } from '../../iam/sessions.ts';
import { mintToken, verifyToken } from '../../iam/tokens.ts';
import { listAccessibleNotices } from '../../inbox/comment-notices.ts';
import { type Message, messageAwaits, targetedMessages } from '../../inbox/target.ts';
import { hashPassword, randomId, sha256Hex } from '../../lib/crypto.ts';
import { type ShareAudience, audienceAdmits, audienceWithin, parseShareAudience } from '../../links/audience.ts';
import { FieldRequestError, createFieldRequest } from '../../links/design-fields.ts';
import { linkPasswordHtml } from '../../links/password-page.ts';
import {
  DEFAULT_TTL_SEC, LINK_ACCESS_MAX_SEC, LINK_MAX_TTL_HOURS, type LinkKind, type LinkRecord, linkPath,
  linkResourceSelectors,
} from '../../links/sign.ts';
import { CHOICE_NOTE_MAX, type PinLookup, currentFingerprint } from '../../programmes/rights.ts';
import { isProgrammeScoped } from '../../programmes/types.ts';
import { type Grant, type Role, denialCode, evaluate } from '../../rbac/evaluate.ts';
import { type ProjectAccess, accessAtLeast, canSeeProject, effectiveProjectAccess } from '../../rbac/project-access.ts';
import type { Profile } from '../../render/contract.ts';
import type { ProjectRecord, SessionRecord, Store, UserRecord } from '../../store/types.ts';
import { createRouter, readJson, sendError, sendJson } from '../router.ts';
import { LINK_KINDS } from '../app-support.ts';

/** What these routes use from the rest of the app (api/app.ts puts it together). */
export interface LinkRoutesWiring {
  readonly store: Store;
  readonly router: ReturnType<typeof createRouter>;
  readonly memberOf: (req: IncomingMessage) => Promise<UserRecord | null>;
  readonly config: InstanceConfig;
  readonly returnToSafe: (raw: string | null) => string;
  readonly callerSeesCollection: (user: { groups: string[]; role?: string; }, collection: CollectionRecord) => boolean;
  readonly auditBody: (actor: string, action: string, subject: string, payload?: Record<string, unknown>) => AuditEventBody;
  readonly secrets: Secrets;
  readonly audit: (actor: string, action: string, subject: string, payload?: Record<string, unknown>) => Promise<AuditEvent>;
  readonly secure: boolean;
  readonly linkVerify: ReturnType<typeof linkKeys>;
  readonly passwordPageHeaders: { 'content-type': string; 'cache-control': string; 'x-content-type-options': string; 'referrer-policy': string; 'content-security-policy': string; };
  readonly wantsHtml: (req: IncomingMessage) => boolean;
  readonly resolveAssetAlias: (assetId: string) => Promise<string>;
  readonly automationMayUse: (caller: NonNullable<Awaited<ReturnType<(req: IncomingMessage) => Promise<{ user: UserRecord | null; profile: Profile; principal: string; groups: string[]; } | null>>>>, toolId: string) => Promise<boolean>;
  readonly projectAccessOf: (user: UserRecord, project: ProjectRecord, grants?: Grant[]) => Promise<ProjectAccess>;
  readonly projectAllows: (res: ServerResponse, access: ProjectAccess, min: ProjectAccess, what: string) => boolean;
  readonly canEditDesignFields: (user: UserRecord, session: SessionRecord) => Promise<boolean>;
  readonly callerSeesAsset: (user: UserRecord, rawId: string) => Promise<boolean>;
  readonly entriesSeenBy: (groups: string[]) => Promise<Map<string, AssetIndexEntry>>;
  readonly pinsNow: () => Promise<PinLookup>;
  readonly joinLinks: Pick<JoinLinks, 'create' | 'revoke'>;
  readonly describeLinkInvitation: (link: LinkRecord, fullUrl: string, sender: UserRecord) => Promise<{ outcome: string; firstScreen: string; recipientSummary: string; message: string; }>;
}

export function registerLinkRoutes(wiring: LinkRoutesWiring) {
  const { store, router, memberOf, config, returnToSafe, callerSeesCollection, auditBody, secrets, audit, secure, linkVerify, passwordPageHeaders } = wiring;

  // ── inbox ─────────────────────────────────────────────────────────────────
  /**
   * The messages this person is shown: targeted at them, not acknowledged,
   * and still about something they can reach (plan 76 M4). A project share or
   * a live-collab invite is hidden once they can no longer see its project, an
   * invite also once its session is deleted, and a project access request once
   * they no longer manage that project. Hidden, not deleted: a message comes
   * back if the access does. Other kinds, and messages without the ids to
   * check, are shown as before.
   */
  const inboxMessages = async (user: UserRecord, grants: Grant[], client: { shell?: string; engine?: string } = {}): Promise<Message[]> => {
    const acked = await store.acksFor(user.id);
    const targeted = targetedMessages(await store.listMessages(), {
      groups: user.groups,
      userId: user.id,
      ...(isProgrammeScoped(user.groups, user.role) ? { programmeScoped: true } : {}),
      ...(client.shell ? { shell: client.shell } : {}),
      ...(client.engine ? { engineVersion: client.engine } : {}),
    }, acked);
    const projectOf = (m: Message): string | undefined =>
      m.kind === 'share' || m.kind === 'collab' || (m.kind === 'request' && m.data?.['requestKind'] === 'project') ? m.data?.['projectId'] : undefined;
    const sessionOf = (m: Message): string | undefined => (m.kind === 'collab' ? m.data?.['sessionId'] : undefined);
    const projectIds = [...new Set(targeted.flatMap((m) => projectOf(m) ?? []))];
    const sessionIds = [...new Set(targeted.flatMap((m) => sessionOf(m) ?? []))];
    if (!projectIds.length && !sessionIds.length) return targeted;
    const [projects, sessions, memberships] = await Promise.all([
      Promise.all(projectIds.map((id) => store.getProject(id))),
      Promise.all(sessionIds.map((id) => store.getSession(id))),
      store.listUserProjectMemberships(user.id),
    ]);
    const projectById = new Map(projects.flatMap((p) => (p ? [[p.id, p] as const] : [])));
    const liveSessions = new Set(sessions.flatMap((s) => (s && !s.deletedAt ? [s.id] : [])));
    const memberOfProject = new Map(memberships.map((m) => [m.projectId, m]));
    return targeted.filter((m) => {
      const sessionId = sessionOf(m);
      if (sessionId && !liveSessions.has(sessionId)) return false;
      const projectId = projectOf(m);
      if (!projectId) return true;
      const project = projectById.get(projectId);
      const membership = memberOfProject.get(projectId) ?? null;
      if (!project) return false;
      return m.kind === 'request'
        ? accessAtLeast(effectiveProjectAccess(user, project, membership, grants), 'manager')
        : canSeeProject(user, project, membership);
    });
  };

  // The shell asks again when its tab regains focus and once a minute while
  // it is visible (plans/74 invite spec R5), so a quiet read is a 304. The
  // ETag is a hash of exactly what this caller is shown: a new message, an
  // acknowledgement, an edit or a message reaching its end all move it, and so
  // does a comment notice arriving, changing or being acknowledged. `unread`
  // counts the messages and notices shown, the same count org-config carries
  // as `inboxUnread`.
  router.add('GET', '/api/v1/inbox', async (req, res) => {
    const user = await memberOf(req);
    if (!user) return sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
    const client = parseClientHeader(req.headers['x-lolly-client'] as string | undefined);
    const grants = await store.listGrants();
    const [shown, notices] = await Promise.all([
      inboxMessages(user, grants, { ...(client?.shell ? { shell: client.shell } : {}), ...(client?.engine ? { engine: client.engine } : {}) }),
      listAccessibleNotices({ store, config }, user, { grants }),
    ]);
    const msgs = [...shown, ...notices].map((m) => ({ ...m, awaits: messageAwaits(m) }));
    const etag = `"ib-${sha256Hex(JSON.stringify(msgs)).slice(0, 16)}"`;
    const headers = { etag, 'cache-control': 'private, no-cache' };
    const asked = String(req.headers['if-none-match'] ?? '').split(',').map((t) => t.trim().replace(/^W\//, ''));
    if (asked.includes(etag)) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
    sendJson(res, 200, { messages: msgs, unread: msgs.length }, headers);
  });

  // A comment notice (`cn_…`) is a row of its own: acknowledging it deletes
  // the caller's row and nobody else's, and never writes the message-ack
  // table, so the next reply in that thread shows a notice again.
  router.add('POST', '/api/v1/inbox/:id/ack', async (req, res, ctx) => {
    const user = await memberOf(req);
    if (!user) return sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
    const id = ctx.params.id as string;
    if (id.startsWith('cn_')) await store.deleteCommentNotices(user.id, { ids: [id] });
    else await store.ackMessage(id, user.id);
    sendJson(res, 200, { ok: true });
  });

  // ── links ─────────────────────────────────────────────────────────────────
  const resolveShareAudience = async (raw: unknown): Promise<ShareAudience> => {
    const audience = parseShareAudience(raw);
    if (audience.mode !== 'restricted') return audience;
    const users: string[] = [];
    for (const value of audience.users) {
      if (!value.includes('@')) { users.push(value); continue; }
      const found = (await store.findUsersByEmail(value)).filter(p => !p.disabledAt);
      if (found.length !== 1) throw new Error('Each recipient email must identify one active account.');
      users.push(found[0]!.id);
    }
    return { ...audience, users: [...new Set(users)].sort() };
  };
  const linkAudience = (link: LinkRecord): ShareAudience => link.target.audience ?? { mode: link.pwHash ? 'password' : 'public' };
  const admitLinkRecipient = async (req: IncomingMessage, res: ServerResponse, link: LinkRecord): Promise<boolean> => {
    if (link.target.audience?.mode !== 'restricted') return true;
    res.setHeader('cache-control', 'private, no-store');
    res.setHeader('vary', 'Cookie');
    const person = await memberOf(req);
    if (!person) {
      if (req.method === 'GET' && wiring.wantsHtml(req)) {
        const back = new URL(req.url ?? '/', config.instance.baseUrl);
        back.searchParams.delete('password');
        res.writeHead(303, { location: `/api/auth/login?returnTo=${encodeURIComponent(returnToSafe(back.pathname + back.search))}`, 'referrer-policy': 'no-referrer' });
        res.end();
      } else sendError(res, 401, 'SIGN_IN_REQUIRED', 'Sign in to open this restricted link.');
      return false;
    }
    if (!audienceAdmits(link.target.audience, person) || !evaluate({ userId: person.id, groups: person.groups, role: person.role as Role }, 'catalog.read', ['*'], await store.listGrants())) {
      sendError(res, 403, 'RECIPIENT_NOT_ALLOWED', 'This link is shared with selected people and groups.'); return false;
    }
    return true;
  };
  const reviewedAssetAllowsLink = async (link: LinkRecord, id: string): Promise<boolean> => {
    const rec = await store.getInstanceAsset(await wiring.resolveAssetAlias(id));
    if (!rec?.submission?.sharing) return true;
    const snapshot = link.target.reviewedAssets?.find(a => a.id === id);
    return rec.submission.state === 'live' && !!snapshot && snapshot.checksum === rec.submission.checksum
      && (rec.entry.formats ?? []).every(f => f.checksum === snapshot.checksum)
      && audienceWithin(rec.submission.sharing, linkAudience(link), !!link.pwHash);
  };

  router.add('POST', '/api/v1/links', async (req, res, ctx) => {
    const user = await memberOf(req);
    if (!user) return sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
    const body = (await readJson(req)) as {
      kind?: LinkKind; target?: LinkRecord['target']; audience?: unknown; ttlHours?: number; password?: string; projectId?: string; fieldRevision?: number; includeHeld?: unknown; note?: unknown;
      accounts?: unknown;
    } | null;
    const kind = body?.kind;
    if (!kind || !LINK_KINDS.includes(kind)) return sendError(res, 400, 'INVALID_INPUT', 'kind must be share|embed|download|guest-edit');
    if (!body?.target || (!body.target.toolId && !body.target.sessionId && !body.target.assetId && !body.target.collectionId)) {
      return sendError(res, 400, 'INVALID_INPUT', 'target.toolId, target.sessionId, target.assetId or target.collectionId required');
    }
    if (body.target.fieldRequest !== undefined && (kind !== 'guest-edit' || body.target.toolId !== 'design' || !body.target.sessionId || body.target.params || body.target.open || body.target.assetId || body.target.collectionId)) {
      return sendError(res, 400, 'INVALID_INPUT', 'Field requests need a saved Design document.');
    }
    if (body.password !== undefined && (typeof body.password !== 'string' || body.password.length > 1024)) return sendError(res, 400, 'INVALID_INPUT', 'Password must be text, at most 1024 characters.');
    try {
      const audience = await resolveShareAudience(body.audience ?? body.target.audience ?? { mode: body.password ? 'password' : 'public' });
      if (kind === 'guest-edit' && audience.mode === 'restricted') return sendError(res, 400, 'INVALID_INPUT', 'Restricted recipients apply to file sharing, not guest editing.');
      if (audience.mode === 'password' && !body.password) return sendError(res, 400, 'INVALID_INPUT', 'Choose a password for this link.');
      const { reviewedAssets: _untrusted, joinLinkId: _made, ...target } = body.target;
      body.target = { ...target, audience };
    } catch (error) { return sendError(res, 400, 'INVALID_INPUT', (error as Error).message); }
    // The server alone writes target.includeHeld (plans/82 M4).
    if (body.target.includeHeld !== undefined) {
      const { includeHeld: _fromRequest, ...target } = body.target;
      body.target = target;
    }
    // An asset target has no tool to open, so it cannot admit a guest seat
    // (plans/31 §2 1b names share/embed/download only). Refuse rather than
    // mint a guest link whose target the collab gateway could never resolve.
    if (kind === 'guest-edit' && (body.target.assetId || body.target.collectionId)) {
      return sendError(res, 400, 'INVALID_INPUT', 'guest-edit links target a tool, not a catalog asset');
    }
    // A collection is a LIST, so it has no single byte stream an `<img src>`
    // could point at. `share` serves its listing page and `download` serves the
    // zip; `embed` would have to invent a third meaning, and the one it would
    // invent - this org's curated set in an iframe on any site - is the brand
    // portal plans/25 refuses. Refused at mint, where it is legible.
    if (kind === 'embed' && body.target.collectionId) {
      return sendError(res, 400, 'INVALID_INPUT', 'a collection link is share (its listing page) or download (its zip), never embed');
    }
    if (body.target.collectionId && body.target.assetId) {
      return sendError(res, 400, 'INVALID_INPUT', 'a link targets one collection or one asset, not both');
    }
    const accounts = body.accounts === true ? {} : body.accounts as { maxPeople?: unknown } | undefined | false;
    if (accounts && (typeof accounts !== 'object' || kind !== 'guest-edit' || !body.target.toolId || body.target.sessionId)) {
      return sendError(res, 400, 'INVALID_INPUT', 'visitors can create an account from a guest link to a tool only', { field: 'accounts' });
    }
    const action = kind === 'guest-edit' ? 'link.create-guest' : 'link.create';
    const grants = await store.listGrants();
    // The SAME selectors the gateway's per-gesture re-check asks with
    // (`mayCreateGuestLinks`, `links/sign.ts`'s own doc on why this is one
    // function) - a tool-scoped grant must authorize the identical resource
    // shape at mint time and on every later gesture, or the two silently disagree.
    const selectors = linkResourceSelectors(body.target);
    if (!evaluate({ userId: user.id, groups: user.groups, role: user.role as Role }, action, selectors, grants)) {
      return sendError(res, 403, denialCode(action), `not allowed: ${action}`);
    }
    if (body.target.toolId && !await wiring.automationMayUse({ user, groups: user.groups, profile: {}, principal: `user:${user.id}` }, body.target.toolId)) return sendError(res, 403, 'FORBIDDEN', 'you cannot use this tool');
    // An open link (target.open) lets its recipients render the tool with inputs
    // of their own on the server. A link only hands on what its minter could
    // already do, so the minter needs export.server for the tool.
    if (body.target.open !== undefined) {
      if (typeof body.target.open !== 'boolean') return sendError(res, 400, 'INVALID_INPUT', 'target.open must be true or false');
      if (!body.target.open) {
        const { open: _closed, ...closed } = body.target;
        body.target = closed;
      } else {
        if (kind === 'guest-edit' || !body.target.toolId || body.target.assetId || body.target.collectionId) {
          return sendError(res, 400, 'INVALID_INPUT', 'only a share, embed or download link to a tool can let recipients change it');
        }
        if (!evaluate({ userId: user.id, groups: user.groups, role: user.role as Role }, 'export.server', [`tool:${body.target.toolId}`, '*'], grants)) {
          return sendError(res, 403, 'FORBIDDEN', 'letting recipients change a link needs export.server for the tool');
        }
      }
    }
    if (kind === 'guest-edit' && !config.policy.guestLinks.enabled) {
      return sendError(res, 403, 'GUEST_LINKS_DISABLED', 'guest links are disabled on this deployment');
    }
    // A link's target.sessionId is a destination the MINTER must already be
    // able to reach - plans/02 §8's "destination project/session so the
    // guest's work saves server-side" presumes the inviter picked one of
    // their OWN sessions, not any id in the instance. Without this, holding
    // `link.create-guest` (a per-group grant, not "trust every project") is
    // enough to mint a writer seat on a session whose project the minter
    // cannot themselves see - bypassing `canSeeProject`, `collab.join` and
    // `session.edit` in one HTTP call. Checked with the exact gate
    // `GET /api/v1/sessions/:id` uses, so a mint can never reach further than
    // a plain read of the same session would. A guest-edit link hands out a
    // writer seat, so it needs what a save needs: editor on the project
    // (plans/74), never a viewer membership.
    if (body.target.sessionId) {
      const targetSession = await store.getSession(body.target.sessionId);
      if (!targetSession) return sendError(res, 404, 'NOT_FOUND', 'no such session');
      const targetProject = await store.getProject(targetSession.projectId);
      if (!targetProject) return sendError(res, 403, 'FORBIDDEN', 'you cannot see this session');
      const access = await wiring.projectAccessOf(user, targetProject, grants);
      if (!wiring.projectAllows(res, access, kind === 'guest-edit' ? 'editor' : 'viewer', 'session')) return;
      if (body.target.fieldRequest !== undefined) {
        if (targetSession.toolId !== 'design' || targetSession.deletedAt || body.projectId && body.projectId !== targetSession.projectId || !await wiring.canEditDesignFields(user, targetSession)) {
          return sendError(res, 403, 'FORBIDDEN', 'The saved design cannot be shared for field edits.');
        }
        if (body.fieldRevision !== targetSession.rev) return sendError(res, 409, 'SESSION_CHANGED', 'The design changed. Reopen Share to use its current fields.');
        const requested = body.target.fieldRequest;
        try { body.target.fieldRequest = await createFieldRequest(targetSession.inputs, requested?.mode, requested?.ids); }
        catch (error) { if (error instanceof FieldRequestError) return sendError(res, error.status, 'INVALID_INPUT', error.message); throw error; }
      }

    }
    // Exposure is checked HERE, once, at mint (plans/31 §2 1b): a link is a
    // bearer credential for the bytes the minter could already fetch, never a
    // way to reach past their own group visibility. Lifecycle is deliberately
    // NOT checked here - it is re-read on every resolve, so a link minted today
    // stops serving the moment the asset expires or is revoked.
    if (body.target.assetId) {
      const assetId = body.target.assetId.trim();
      if (!assetId || assetId.includes('..') || !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(assetId)) {
        return sendError(res, 400, 'INVALID_INPUT', 'bad asset id');
      }
      if (!(await wiring.callerSeesAsset(user, assetId))) {
        return sendError(res, 403, 'FORBIDDEN', 'you cannot see this asset');
      }
    }
    // A collection target is the same rule one level up (plans/31 §5), and it
    // takes BOTH halves: the minter must be able to see the collection, and
    // every member it names.
    //
    // The curation-time check on `PUT /catalog/collections/:id` is not enough on
    // its own, because it binds the CURATOR. `link.create` is a plain member
    // default while `catalog.collection.manage` is admin, so a widely visible
    // collection (`groups: '*'`) curated by someone who can see every member is
    // otherwise a laundry: a member who is individually denied `inst/hero`
    // mints a link on the set and the bearer surface hands them the bytes, the
    // feed's narrowing (`composeCollections`) having no say once a link exists.
    // Asked per member here, where the caller still has an identity, so the
    // invariant a link rests on - it can only hand on access its minter already
    // had - holds for the minter and not merely for the curator.
    //
    // Refused as a COUNT rather than a list of ids: the minter did not choose
    // this membership (the curator did), so naming the assets they are denied
    // would itself be a reach past their exposure. The curator's own PUT does
    // name them, because there the person supplied the ids.
    if (body.target.collectionId) {
      const collection = await store.getCollection(String(body.target.collectionId).trim());
      if (!collection || !callerSeesCollection(user, collection)) {
        return sendError(res, 403, 'FORBIDDEN', 'you cannot see this collection');
      }
      let unseen = 0;
      for (const memberId of collection.members) {
        if (!(await wiring.callerSeesAsset(user, memberId))) unseen++;
      }
      if (unseen) {
        return sendError(res, 403, 'MEMBER_NOT_VISIBLE',
          `this collection holds ${unseen} asset${unseen === 1 ? '' : 's'} you cannot see - ask its curator to share it`);
      }
      body.target = { ...body.target, collectionId: collection.id };
    }
    // Licences (plans/82 M4). `?dryRun=1` lists which files the link would
    // carry and which the licence gate holds back, with the reason, and writes
    // nothing. `includeHeld: true` from a member of staff records the held
    // files on the signed target, each with the fingerprint of its facts.
    const dryRun = ctx.url.searchParams.get('dryRun') === '1';
    if (body.note !== undefined && (typeof body.note !== 'string' || body.note.trim().length > CHOICE_NOTE_MAX)) return sendError(res, 400, 'INVALID_INPUT', `note is text, at most ${CHOICE_NOTE_MAX} characters`);
    const linkNote = typeof body.note === 'string' ? body.note.trim() : '';
    if (dryRun || body.includeHeld === true) {
      if (!body.target.assetId && !body.target.collectionId) return sendError(res, 400, 'INVALID_INPUT', 'a dry run and includeHeld are for links to catalog files');
      if (!dryRun && isProgrammeScoped(user.groups, user.role)) return sendError(res, 403, 'FORBIDDEN', 'only staff can send files held back by their licence');
      const ids = body.target.collectionId ? (await store.getCollection(body.target.collectionId))?.members ?? [] : [body.target.assetId!.trim()];
      const [engine, seen, pins] = await Promise.all([loadRightsEngine(), wiring.entriesSeenBy(user.groups), wiring.pinsNow()]);
      // Each file is classified as the bytes route will serve it: through its
      // alias, as the link is judged at every fetch.
      const resolvedIds = await Promise.all(ids.map((id) => wiring.resolveAssetAlias(id)));
      const files = ids.map((id, i) => {
        const entry = seen.get(resolvedIds[i]!) ?? seen.get(id);
        return { id, entry, answer: entry ? rightsAnswer(engine, entry) : null };
      });
      if (dryRun) {
        return sendJson(res, 200, {
          dryRun: true,
          travel: files.filter((f) => f.answer && f.answer.state !== 'held').length,
          held: files.filter((f) => f.answer?.state === 'held').length,
          files: files.map(({ id, entry, answer }) => ({
            id, name: entry && typeof entry.name === 'string' ? entry.name : id,
            ...(answer?.state === 'held'
              ? { travels: false, licence: answer.licence, declared: answer.declared, category: answer.category, reason: answer.reason, ...(answer.conditions?.length ? { conditions: answer.conditions } : {}) }
              : answer ? { travels: true, ...(answer.state === 'travels' ? { licence: answer.licence } : {}) } : { travels: null }),
          })),
        }, { 'cache-control': 'no-store' });
      }
      const held = files.flatMap((f) => (f.entry && f.answer?.state === 'held' ? [{ id: f.id, fingerprint: currentFingerprint(engine, f.entry, 'link', pins) }] : []));
      // A file whose bytes carry no checksum cannot be remembered by its facts,
      // so it is never sent anyway: the link is made without it, or not at all.
      const unnamed = held.filter((h) => h.fingerprint === null).length;
      if (unnamed) return sendError(res, 409, 'NO_FILE_IDENTITY', `Held files with no checksum cannot be sent anyway (${unnamed} here). Make the link without the held files.`);
      if (held.length) body.target = { ...body.target, includeHeld: held.map((h) => ({ id: h.id, fingerprint: h.fingerprint! })) };
    }
    const reviewedAssets: Array<{ id: string; checksum: string }> = [];
    const shareIds = body.target.collectionId ? (await store.getCollection(body.target.collectionId))?.members ?? [] : body.target.assetId ? [body.target.assetId] : [];
    for (const id of shareIds) {
      const rec = await store.getInstanceAsset(await wiring.resolveAssetAlias(id));
      const submission = rec?.submission;
      if (!submission?.sharing) continue;
      if (submission.state !== 'live' || !(rec!.entry.formats ?? []).every(f => f.checksum === submission.checksum)
        || !audienceWithin(submission.sharing, body.target.audience!, !!body.password)) return sendError(res, 403, 'AUDIENCE_NOT_APPROVED', 'This file has not been approved for that content and audience.');
      reviewedAssets.push({ id, checksum: submission.checksum });
    }
    if (reviewedAssets.length) body.target.reviewedAssets = reviewedAssets;
    const maxTtl = kind === 'guest-edit' ? config.policy.guestLinks.maxTtlHours : LINK_MAX_TTL_HOURS;
    const defTtl = kind === 'guest-edit' ? config.policy.guestLinks.defaultTtlHours : DEFAULT_TTL_SEC[kind] / 3600;
    if (body.ttlHours !== undefined && (typeof body.ttlHours !== 'number' || !Number.isFinite(body.ttlHours) || body.ttlHours <= 0)) return sendError(res, 400, 'INVALID_INPUT', 'ttlHours must be a positive finite number');
    const ttlHours = Math.min(body.ttlHours ?? defTtl, maxTtl);
    const id = randomId(10);
    const exp = Math.floor(Date.now() / 1000) + Math.floor(ttlHours * 3600);
    // `accounts` lets visitors of a tool's guest link create an account too: an
    // open invite link (access/join-links.ts) that ends when this one does.
    if (accounts) {
      const made = await wiring.joinLinks.create(user, {
        maxPeople: accounts.maxPeople, expiresAt: new Date(exp * 1000).toISOString(), opens: { toolId: body.target.toolId }, linkId: id,
      });
      if ('refusal' in made) return sendError(res, made.refusal.status, made.refusal.code, made.refusal.message);
      body.target = { ...body.target, joinLinkId: made.link.id };
    }
    const link: LinkRecord = {
      id,
      kind,
      target: body.target,
      exp,
      createdBy: user.id,
      createdAt: new Date().toISOString(),
      ...(body.password ? { pwHash: await hashPassword(body.password) } : {}),
      ...(body.projectId ? { projectId: body.projectId } : {}),
    };
    // The link and its row commit together: a link carrying held files never
    // exists without the audit that records the choice (plans/82 M4).
    await store.putLinkAudited(link, auditBody(`user:${user.id}`, 'link.create', `link:${link.id}`, {
      kind, audience: body.target.audience, toolId: body.target.toolId ?? null, assetId: body.target.assetId ?? null,
      collectionId: body.target.collectionId ?? null, ...(link.target.open ? { open: true } : {}),
      ...(link.target.includeHeld ? { includeHeld: link.target.includeHeld.map((h) => h.id), ...(linkNote ? { note: linkNote } : {}) } : {}),
    }));
    const fullUrl = `${config.instance.baseUrl}${linkPath(link, secrets.link)}`;
    const invitation = await wiring.describeLinkInvitation(link, fullUrl, user);
    sendJson(res, 201, { id: link.id, kind, url: fullUrl, expiresAt: new Date(link.exp * 1000).toISOString(),
      invitation,
      ...(link.target.open ? { open: true } : {}), ...(link.target.includeHeld ? { includeHeld: link.target.includeHeld.length } : {}),
      ...(link.target.joinLinkId ? { inviteLinkId: link.target.joinLinkId } : {}) });
  });

  router.add('POST', '/api/v1/links/:id/revoke', async (req, res, ctx) => {
    const user = await memberOf(req);
    if (!user) return sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
    const link = await store.getLink(ctx.params.id as string);
    if (!link) return sendError(res, 404, 'NOT_FOUND', 'no such link');
    const grants = await store.listGrants();
    const mayRevoke = link.createdBy === user.id ||
      evaluate({ userId: user.id, groups: user.groups, role: user.role as Role }, 'link.revoke', ['*'], grants);
    if (!mayRevoke) return sendError(res, 403, 'FORBIDDEN', 'not your link');
    await store.revokeLink(link.id, new Date().toISOString());
    await audit(`user:${user.id}`, 'link.revoke', `link:${link.id}`);
    if (link.target.joinLinkId) await wiring.joinLinks.revoke(link.target.joinLinkId, `user:${user.id}`);
    sendJson(res, 200, { ok: true });
  });

  // Link passwords (plan 80 E0b). The password arrives once, in the body of
  // POST /l/:id, and the answer is an HttpOnly cookie scoped to the link's own
  // path, so later requests (a collection's items and zip included) carry no
  // password in their URLs. The cookie only stands in for the password: the
  // signature, expiry and revocation are still checked on every request, and
  // it dies with the link's password hash.
  const linkAccessName = (link: LinkRecord): string => `lw_link_${link.id}`;
  const linkAccessBinding = (link: LinkRecord): string => sha256Hex(`${link.id}.${link.pwHash ?? ''}`).slice(0, 32);
  const linkAccessCookie = (link: LinkRecord): string => {
    const ttl = Math.max(1, Math.min(LINK_ACCESS_MAX_SEC, link.exp - Math.floor(Date.now() / 1000)));
    const token = mintToken('lw/link-access', { l: link.id, h: linkAccessBinding(link) }, secrets.link, ttl);
    return [`${linkAccessName(link)}=${token}`, `Path=/l/${link.id}`, 'HttpOnly', 'SameSite=Lax', `Max-Age=${ttl}`, ...(secure ? ['Secure'] : [])].join('; ');
  };
  const linkAccessOk = (req: IncomingMessage, link: LinkRecord): boolean => {
    const raw = parseCookies(req.headers.cookie)[linkAccessName(link)];
    const box = raw ? verifyToken<{ l?: unknown; h?: unknown }>('lw/link-access', raw, linkVerify) : null;
    return !!box && box.l === link.id && box.h === linkAccessBinding(link);
  };
  /** Adds a cookie without dropping one already set, such as a renewed session. */
  const appendSetCookie = (res: ServerResponse, cookie: string): void => {
    const prior = res.getHeader('set-cookie');
    res.setHeader('set-cookie', [...(prior === undefined ? [] : Array.isArray(prior) ? prior : [String(prior)]), cookie]);
  };
  /** The address a password form posts to and returns to: the signature, and a
   *  guest-edit link's chosen name, and nothing else. */
  const linkFormPath = (link: LinkRecord, url: URL): string => {
    const name = url.searchParams.get('name');
    return `/l/${link.id}?s=${encodeURIComponent(url.searchParams.get('s') ?? '')}${name === null ? '' : `&name=${encodeURIComponent(name)}`}`;
  };
  const sendLinkPasswordPage = (res: ServerResponse, status: number, link: LinkRecord, url: URL, error?: string): void => {
    res.writeHead(status, passwordPageHeaders);
    res.end(linkPasswordHtml(config.instance.name, { action: linkFormPath(link, url), ...(error ? { error } : {}) }));
  };
  return { inboxMessages, linkAccessOk, appendSetCookie, linkAccessCookie, admitLinkRecipient, sendLinkPasswordPage, linkFormPath, reviewedAssetAllowsLink, resolveShareAudience };
}
