// SPDX-License-Identifier: MPL-2.0
/**
 * Open invite links: one address, sent to a group chat, that many different
 * people create an account through.
 *
 *   GET    /api/v1/invite-links       every link, and what this caller may give
 *   POST   /api/v1/invite-links       make one: name, maxPeople, expiresAt, groups, opens
 *   PATCH  /api/v1/invite-links/:id   change its name, maxPeople or expiresAt
 *   DELETE /api/v1/invite-links/:id   turn it off
 *   GET    /l/team/:token             the page it opens
 *   POST   /api/auth/join             start a sign-in from that page
 *
 * A link always ends, may cap how many accounts it makes, and may lead to a
 * tool with the inputs it was shared with. It gives an ordinary account and
 * the groups its maker chose, never a role above author. A place is taken
 * only after a sign-in has proved the address (`claim`, called from
 * api/routes/linked-sign-ins.ts), and what admits the person then is an
 * ordinary invitation, so revoking someone works as for anybody else.
 *
 * The link starts Google, GitHub and other single sign-on only. Email and
 * password sign-in needs an address someone has vouched for, which a link in
 * a chat cannot do.
 *
 * Its maker answers for the link: each use asks again whether they may still
 * invite people and give those groups. The GET writes nothing, so a chat
 * preview that opens the link takes no place.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AuditEvent } from '../audit/chain.ts';
import type { InstanceConfig } from '../config/instance.ts';
import { readJson, sendError, sendJson, type createRouter } from '../api/router.ts';
import { linkPath } from '../links/sign.ts';
import { randomId } from '../lib/crypto.ts';
import { inviteDomainAllowed, resolveInvitePolicy } from '../policy/invites.ts';
import { inviteLinkMaxHours, mayMakeInviteLinks } from '../policy/org-config.ts';
import { toolVisibleWithGrants } from '../policy/overlay.ts';
import { domainOfEmail } from '../programmes/domains.ts';
import { effectivePartner } from '../programmes/hold.ts';
import { reservedGroupName } from '../programmes/types.ts';
import { createWindowQuota, nameWithoutEmail } from '../projects/sharing.ts';
import { evaluate, roleAllows, roleFromGroups, type Grant, type Role } from '../rbac/evaluate.ts';
import type { JoinLinkOpens, JoinLinkRecord } from '../store/join-links.ts';
import type { Store, UserRecord } from '../store/types.ts';
import { INVITE_PAGE_HEADERS, inAppBrowser, type ProviderEntry } from './invite-routes.ts';
import { joinAlreadyInHtml, joinButtons, joinClosedHtml, joinOpenHtml, joinPageHtml, joinRefusalWords, type JoinRefusal } from './join-pages.ts';
import { joinPageUrl, mintJoinToken, readJoinToken } from './join-token.ts';
import type { SignInChoice } from './pages.ts';

export const JOIN_LINK_DEFAULT_DAYS = 7;
export const JOIN_LINK_MAX_DAYS = 366;
export const JOIN_LINK_MAX_PEOPLE = 10_000;
/** New links one person may make in a day. */
export const JOIN_LINKS_PER_DAY = 50;
export const JOIN_LINK_NAME_MAX = 80;
/** The most text a shared tool's inputs may come to. */
export const JOIN_LINK_PARAMS_MAX = 64_000;
/** A longer address goes in a page: proxies refuse long response headers. */
const REDIRECT_MAX = 2000;
const DAY = 86_400_000;
const HOUR = 3_600_000;
/** How long a place lasts at least, for a sign-in still being finished. */
const CLAIM_GRACE = HOUR;

type Refusal = { status: number; code: string; message: string; field?: string };
const NOT_ALLOWED: Refusal = { status: 403, code: 'INVITES_NOT_ALLOWED', message: 'you may not make invite links here' };
/** Why a link that has not ended lets nobody in: something about its maker or
 *  the instance changed after it was made. */
type Pause = 'inviter' | 'groups' | 'invitations';
type Standing = { state: 'live' | 'full' | 'ended' | 'off' } | { state: 'paused'; pause: Pause };

export type JoinLinkInput = { name?: unknown; maxPeople?: unknown; expiresAt?: unknown; groups?: unknown; opens?: unknown };
/** What a verified sign-in tells about the person (iam/oidc.ts MappedIdentity). */
export type JoinIdentity = { email: string; invitationEmails?: string[] };
/** What a guest link's landing hands to the join route: the invite link, and
 *  where to come back to. The landing makes it only once the guest link's own
 *  checks (its signature, end and password) have passed. */
export type GuestStart = { link: string; back: string };
export type JoinRefused = { linkId: string; reason: JoinRefusal; heading: string; why: string };

export interface JoinLinksKit {
  store: Store;
  config: InstanceConfig;
  linkVerify: readonly string[];
  linkSecret: string;
  memberOf(req: IncomingMessage): Promise<UserRecord | null>;
  requireAction(req: IncomingMessage, res: ServerResponse, action: string): Promise<UserRecord | null>;
  formToken(req: IncomingMessage): { nonce: string; cookie: string };
  formTokenOk(req: IncomingMessage, submitted: string | null): boolean;
  readForm(req: IncomingMessage): Promise<{ get(key: string): string } | null>;
  providers(): ProviderEntry[];
  /** A short-lived signed box, for a guest link's sign-in buttons. */
  mintGuestStart(box: GuestStart): string;
  readGuestStart(token: string): GuestStart | null;
  /** The IdP redirect, with the link's id in the signed state. */
  startSignIn(req: IncomingMessage, res: ServerResponse, o: { idpId: string; returnTo: string; joinLinkId: string }): Promise<void>;
  /** Whether this person may invite into these groups (api/routes/invitations.ts). */
  inviteGroupsRefusal(actor: UserRecord, groups: readonly string[]): Promise<Refusal | null>;
  mayUseTool(user: UserRecord, toolId: string): Promise<boolean>;
  toolName(toolId: string): Promise<string | null>;
  audit(actor: string, action: string, subject: string, payload?: Record<string, unknown>): Promise<AuditEvent>;
}

/** What the sign-in callback and guest links use. */
export interface JoinLinks {
  create(actor: UserRecord, input: JoinLinkInput & { linkId?: string }): Promise<{ link: JoinLinkRecord } | { refusal: Refusal }>;
  revoke(id: string, actor: string): Promise<boolean>;
  /** The account part of a guest link's landing, with the form cookie it
   *  needs, or null when no new people can join through the link now. `back`
   *  is the guest link's own address, where the person comes back to. */
  guestPart(req: IncomingMessage, id: string, back: string): Promise<{ html: string; cookie: string } | null>;
  /** Take a place for a new person whose address is proved. Null: they have an
   *  invitation now (or had one), so admission can be asked again. */
  claim(id: string, who: JoinIdentity): Promise<JoinRefused | null>;
  /** The words for someone whose existing account is not admitted. */
  accessEnded(id: string): Promise<JoinRefused>;
}

/** The address of a tool in the app, with the inputs it was shared with. */
export function toolDestination(config: InstanceConfig, opens: { toolId: string; params?: Record<string, unknown> }): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(opens.params ?? {})) if (v != null) q.set(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
  if (!q.size) q.set('template', 'blank');
  return `${config.instance.appUrl?.replace(/\/+$/, '') ?? ''}/#/tool/${encodeURIComponent(opens.toolId)}?${q}`;
}

/** Send someone to a tool. A long address goes in a page, not a header. */
export function openTool(res: ServerResponse, config: InstanceConfig, href: string, tool: string): void {
  if (href.length > REDIRECT_MAX) {
    res.writeHead(200, { ...INVITE_PAGE_HEADERS });
    res.end(joinOpenHtml(config.instance.name, { tool, href }));
    return;
  }
  res.writeHead(303, { location: href, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
  res.end();
}

export function registerJoinLinks(router: ReturnType<typeof createRouter>, kit: JoinLinksKit): JoinLinks {
  const { store, config } = kit;
  const workspace = config.instance.name;
  const quota = createWindowQuota(JOIN_LINKS_PER_DAY, DAY);
  const policy = () => resolveInvitePolicy(config.policy.invites);

  /** The sign-ins that prove an address. */
  const choices = (): SignInChoice[] => kit.providers().filter((p) => p.kind !== 'password')
    .map((p) => ({ idp: p.id, provider: p.name, label: `Continue with ${p.name}` }));

  const makerOf = async (link: JoinLinkRecord): Promise<UserRecord | null> => {
    const user = link.createdBy.startsWith('user:') ? await store.getUser(link.createdBy.slice(5)) : null;
    return user && !user.disabledAt ? effectivePartner(store, user) : null;
  };

  /** Groups a link may give. A link reaches people nobody has named, so it
   *  stops at author and at what an author may do, whoever makes the link, and
   *  leaves partner programmes to their own invitations. */
  const groupsRefusal = async (actor: UserRecord, groups: readonly string[], grants: readonly Grant[]): Promise<Refusal | null> => {
    if (!groups.length) return null;
    const refused = await kit.inviteGroupsRefusal(actor, groups);
    if (refused) return refused;
    const bad = groups.filter((g) => !linkMayGive(g, grants));
    return bad.length
      ? { status: 403, code: 'GROUP_NOT_FOR_LINKS', message: `an invite link cannot give these groups: ${bad.join(', ')}. Invite those people by email.`, field: 'groups' }
      : null;
  };
  const linkMayGive = (group: string, grants: readonly Grant[]): boolean =>
    !reservedGroupName(group)
    && ['viewer', 'member', 'author'].includes(roleFromGroups([group], config.idp.roleGroups))
    && !grants.some((g) => g.principal === `group:${group}` && g.effect === 'allow' && !roleAllows('author', g.action));

  const standingOf = async (link: JoinLinkRecord, grants?: readonly Grant[]): Promise<Standing> => {
    if (link.revokedAt) return { state: 'off' };
    if (Date.parse(link.expiresAt) <= Date.now()) return { state: 'ended' };
    if (config.idp.admission?.invitations === false || !choices().length) return { state: 'paused', pause: 'invitations' };
    const maker = await makerOf(link);
    const now = grants ?? await store.listGrants();
    if (!maker || !mayMakeInviteLinks(config, maker, now as Grant[])) return { state: 'paused', pause: 'inviter' };
    if (await groupsRefusal(maker, link.groups, now)) return { state: 'paused', pause: 'groups' };
    return { state: link.maxPeople !== undefined && link.joined >= link.maxPeople ? 'full' : 'live' };
  };
  const refusalOf = (s: Standing): JoinRefusal | null => (s.state === 'live' ? null : s.state === 'full' || s.state === 'ended' ? s.state : 'gone');

  const nameOf = async (link: JoinLinkRecord): Promise<string | null> => {
    const maker = await makerOf(link);
    return maker ? nameWithoutEmail(maker) : null;
  };
  const refused = async (link: JoinLinkRecord | null, id: string, reason: JoinRefusal, email = ''): Promise<JoinRefused> => ({
    linkId: id, reason,
    ...joinRefusalWords({ workspace, inviter: link ? await nameOf(link) : null, ...(link ? { expiresAt: link.expiresAt } : {}), now: Date.now() }, reason, email),
  });

  // ── reading what an admin asks for ────────────────────────────────────────
  const invalid = (field: string, message: string): { refusal: Refusal } => ({ refusal: { status: 400, code: 'INVALID_INPUT', message, field } });
  const readName = (raw: unknown): string | null | undefined => {
    if (raw === undefined || raw === null) return raw;
    if (typeof raw !== 'string' || raw.trim().length > JOIN_LINK_NAME_MAX) return undefined;
    return raw.trim() || null;
  };
  const readPeople = (raw: unknown): raw is number | null | undefined =>
    raw === undefined || raw === null || (Number.isInteger(raw) && (raw as number) >= 1 && (raw as number) <= JOIN_LINK_MAX_PEOPLE);
  /** The end asked for, when it is one this person may set. */
  const readEnd = (raw: unknown, user: UserRecord, grants: Grant[]): { at: string } | { refusal: Refusal } => {
    const at = typeof raw === 'string' ? Date.parse(raw) : NaN;
    if (!Number.isFinite(at) || at <= Date.now() || at > Date.now() + JOIN_LINK_MAX_DAYS * DAY + 60_000) return invalid('expiresAt', END_RULE);
    const most = inviteLinkMaxHours(config, user, grants);
    if (at > Date.now() + most * HOUR + 60_000) {
      return { refusal: { status: 403, code: 'LINK_TOO_LONG', message: `an invite link you make may last at most ${most} hours`, field: 'expiresAt' } };
    }
    return { at: new Date(at).toISOString() };
  };
  const NAME_RULE = `name is text of at most ${JOIN_LINK_NAME_MAX} characters`;
  const PEOPLE_RULE = `maxPeople is a whole number from 1 to ${JOIN_LINK_MAX_PEOPLE}, or null for no maximum`;
  const END_RULE = `expiresAt is a time in the future, at most ${JOIN_LINK_MAX_DAYS} days away`;

  const readOpens = async (actor: UserRecord, raw: unknown, groups: readonly string[], grants: Grant[]): Promise<{ opens?: JoinLinkOpens } | { refusal: Refusal }> => {
    if (raw === undefined || raw === null) return {};
    const o = raw as { toolId?: unknown; params?: unknown };
    if (typeof o !== 'object' || typeof o.toolId !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(o.toolId)) return invalid('opens', 'opens.toolId names a tool');
    const params = o.params ?? {};
    if (typeof params !== 'object' || Array.isArray(params) || !Object.values(params as object).every((v) => typeof v === 'string')) return invalid('opens', 'opens.params holds text values');
    if (JSON.stringify(params).length > JOIN_LINK_PARAMS_MAX) return invalid('opens', 'This work has too much in it to share by link. Share a saved session instead.');
    if (!await kit.mayUseTool(actor, o.toolId)) return { refusal: { status: 403, code: 'FORBIDDEN', message: 'you cannot use this tool' } };
    // A new person has only the link's groups, so a tool kept to a team would
    // greet them with an error.
    if (!toolVisibleWithGrants((await store.listOverlays()).get(o.toolId), o.toolId, { groups: [...groups], role: roleFromGroups([...groups], config.idp.roleGroups) }, grants)) {
      return { refusal: { status: 409, code: 'TOOL_NOT_FOR_NEW_PEOPLE', message: 'Only some groups can use this tool, so this link would not work for new people.', field: 'opens' } };
    }
    return { opens: { toolId: o.toolId, ...(Object.keys(params).length ? { params: params as Record<string, string> } : {}) } };
  };

  const create: JoinLinks['create'] = async (actor, input) => {
    const grants = await store.listGrants();
    if (!mayMakeInviteLinks(config, actor, grants)) return { refusal: NOT_ALLOWED };
    const name = readName(input.name);
    if (name === undefined && input.name !== undefined) return invalid('name', NAME_RULE);
    if (!readPeople(input.maxPeople)) return invalid('maxPeople', PEOPLE_RULE);
    const end = readEnd(input.expiresAt
      ?? new Date(Date.now() + Math.min(JOIN_LINK_DEFAULT_DAYS * DAY, inviteLinkMaxHours(config, actor, grants) * HOUR)).toISOString(), actor, grants);
    if ('refusal' in end) return end;
    const expiresAt = end.at;
    const groups = input.groups ?? [];
    if (!Array.isArray(groups) || groups.length > 50 || !groups.every((g) => typeof g === 'string' && g.trim())) return invalid('groups', 'groups is a list of at most 50 group names');
    const names = [...new Set(groups.map((g: string) => g.trim()))];
    const refusal = await groupsRefusal(actor, names, grants);
    if (refusal) return { refusal };
    const opens = await readOpens(actor, input.opens, names, grants);
    if ('refusal' in opens) return opens;
    if (!quota.take(actor.id)) return { refusal: { status: 429, code: 'RATE_LIMITED', message: 'You have made many invite links today. Try again tomorrow.' } };
    const link = await store.createJoinLink({
      id: `jl_${randomId(12)}`, ...(name ? { name } : {}), groups: names,
      ...(input.maxPeople ? { maxPeople: input.maxPeople } : {}), expiresAt,
      ...(opens.opens ? { opens: input.linkId ? { toolId: opens.opens.toolId, linkId: input.linkId } : opens.opens } : {}),
      createdBy: `user:${actor.id}`, createdAt: new Date().toISOString(),
    });
    await kit.audit(`user:${actor.id}`, 'invite-link.create', `invite-link:${link.id}`, {
      expiresAt, maxPeople: link.maxPeople ?? null, groups: names, ...(name ? { name } : {}),
      ...(link.opens ? { toolId: link.opens.toolId } : {}), ...(input.linkId ? { linkId: input.linkId } : {}),
    });
    return { link };
  };

  const revoke: JoinLinks['revoke'] = async (id, actor) => {
    const link = await store.revokeJoinLink(id, new Date().toISOString());
    if (link) await kit.audit(actor, 'invite-link.revoke', `invite-link:${id}`, { joined: link.joined });
    return !!link;
  };

  // ── the API ───────────────────────────────────────────────────────────────
  const wire = async (link: JoinLinkRecord, grants?: readonly Grant[]) => {
    const s = await standingOf(link, grants);
    const shared = link.opens?.linkId ? await store.getLink(link.opens.linkId) : null;
    const base = config.instance.baseUrl.replace(/\/+$/, '');
    return {
      id: link.id, name: link.name ?? null, groups: link.groups, maxPeople: link.maxPeople ?? null, joined: link.joined,
      expiresAt: link.expiresAt, createdAt: link.createdAt,
      createdBy: await (async () => {
        const maker = await store.getUser(link.createdBy.slice(5));
        return maker ? { name: nameWithoutEmail(maker) } : null;
      })(),
      status: s.state, ...(s.state === 'paused' ? { pause: s.pause } : {}),
      opens: link.opens ? { toolId: link.opens.toolId, name: await kit.toolName(link.opens.toolId) ?? link.opens.toolId, guests: !!link.opens.linkId } : null,
      url: s.state === 'off' ? null : link.opens?.linkId
        ? (shared && !shared.revokedAt ? `${base}${linkPath(shared, kit.linkSecret)}` : null)
        : joinPageUrl(base, mintJoinToken(link.id, kit.linkSecret)),
    };
  };
  /** Who may see and change links: with `user.invite` every link, without it
   *  the links the person made. The refusal is sent when there is nobody. */
  const manager = async (req: IncomingMessage, res: ServerResponse): Promise<{ user: UserRecord; manages: (link: JoinLinkRecord) => boolean } | null> => {
    const member = await kit.memberOf(req);
    const all = !member || evaluate({ userId: member.id, groups: member.groups, role: member.role as Role }, 'user.invite', ['*'], await store.listGrants());
    const user = all ? await kit.requireAction(req, res, 'user.invite') : member;
    return user ? { user, manages: (link) => all || link.createdBy === `user:${user.id}` } : null;
  };
  /** The link a request names, when this person may change it. */
  const managed = async (req: IncomingMessage, res: ServerResponse, id: string): Promise<{ user: UserRecord; link: JoinLinkRecord } | null> => {
    const who = await manager(req, res);
    if (!who) return null;
    const link = await store.getJoinLink(id);
    if (link && !link.revokedAt && who.manages(link)) return { user: who.user, link };
    sendError(res, 404, 'NOT_FOUND', 'no such invite link');
    return null;
  };
  const refuse = (res: ServerResponse, r: Refusal): void => sendError(res, r.status, r.code, r.message, r.field ? { field: r.field } : undefined);

  router.add('GET', '/api/v1/invite-links', async (req, res) => {
    const who = await manager(req, res);
    if (!who) return;
    const { user } = who;
    const grants = await store.listGrants();
    const available = mayMakeInviteLinks(config, user, grants);
    const local = available ? (await store.listLocalGroups()).map((g) => g.name) : [];
    const groups: string[] = [];
    for (const g of local) if (linkMayGive(g, grants) && !await kit.inviteGroupsRefusal(user, [g])) groups.push(g);
    const links = [];
    for (const link of (await store.listJoinLinks()).filter(who.manages)) links.push(await wire(link, grants));
    sendJson(res, 200, { available, groups, signIns: choices().map((c) => c.provider), links });
  });

  router.add('POST', '/api/v1/invite-links', async (req, res) => {
    // A person answers for a link, so a service token never makes one.
    const user = await kit.memberOf(req);
    if (!user) return sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
    const body = await readJson(req) as JoinLinkInput | null;
    const made = await create(user, { name: body?.name, maxPeople: body?.maxPeople, expiresAt: body?.expiresAt, groups: body?.groups, opens: body?.opens });
    if ('refusal' in made) return refuse(res, made.refusal);
    sendJson(res, 201, { link: await wire(made.link) });
  });

  router.add('PATCH', '/api/v1/invite-links/:id', async (req, res, ctx) => {
    const it = await managed(req, res, ctx.params.id as string);
    if (!it) return;
    const { user, link } = it;
    // A longer or larger link lets more people into its groups, so changing one asks what making one asks.
    const grants = await store.listGrants();
    const no = mayMakeInviteLinks(config, user, grants) ? await groupsRefusal(user, link.groups, grants) : NOT_ALLOWED;
    if (no) return refuse(res, no);
    const body = (await readJson(req) ?? {}) as JoinLinkInput;
    const name = readName(body.name);
    if (name === undefined && body.name !== undefined) return refuse(res, invalid('name', NAME_RULE).refusal);
    if (!readPeople(body.maxPeople)) return refuse(res, invalid('maxPeople', PEOPLE_RULE).refusal);
    let expiresAt: string | undefined;
    if (body.expiresAt !== undefined) {
      if (link.opens?.linkId) return sendError(res, 409, 'FIXED_END', 'a guest link ends when it was set to end; share the tool again for longer', { field: 'expiresAt' });
      const end = readEnd(body.expiresAt, user, grants);
      if ('refusal' in end) return refuse(res, end.refusal);
      expiresAt = end.at;
    }
    const next = await store.updateJoinLink(link.id, {
      ...(name !== undefined ? { name } : {}), ...(body.maxPeople !== undefined ? { maxPeople: body.maxPeople } : {}), ...(expiresAt ? { expiresAt } : {}),
    });
    if (!next) return sendError(res, 404, 'NOT_FOUND', 'no such invite link');
    await kit.audit(`user:${user.id}`, 'invite-link.update', `invite-link:${link.id}`, {
      ...(name !== undefined ? { name } : {}), ...(body.maxPeople !== undefined ? { maxPeople: body.maxPeople } : {}), ...(expiresAt ? { expiresAt } : {}),
    });
    sendJson(res, 200, { link: await wire(next) });
  });

  router.add('DELETE', '/api/v1/invite-links/:id', async (req, res, ctx) => {
    const it = await managed(req, res, ctx.params.id as string);
    if (!it) return;
    if (!await revoke(it.link.id, `user:${it.user.id}`)) return sendError(res, 404, 'NOT_FOUND', 'no such invite link');
    res.writeHead(204); res.end();
  });

  // ── the page ──────────────────────────────────────────────────────────────
  const send = (res: ServerResponse, status: number, html: string, cookies: string[] = []): void => {
    res.writeHead(status, { ...INVITE_PAGE_HEADERS, ...(cookies.length ? { 'set-cookie': cookies } : {}) });
    res.end(html);
  };
  const home = `${config.instance.appUrl?.replace(/\/+$/, '') ?? ''}/`;
  /** The link a token names. A guest link's has a page of its own (/l/:id). */
  const load = async (token: string): Promise<JoinLinkRecord | null> => {
    const id = readJoinToken(token, kit.linkVerify);
    const link = id ? await store.getJoinLink(id) : null;
    return link && !link.opens?.linkId ? link : null;
  };
  const showPage = async (req: IncomingMessage, res: ServerResponse, token: string, opts: { status?: number; expired?: boolean } = {}): Promise<void> => {
    const link = await load(token);
    const member = link ? await kit.memberOf(req) : null;
    const standing: Standing = link ? await standingOf(link) : { state: 'off' };
    if (link && member) {
      // Someone who just joined comes back here on the way to the tool, perhaps
      // on the last place, so a full link still opens for members.
      if (link.opens && (standing.state === 'live' || standing.state === 'full')) {
        return openTool(res, config, toolDestination(config, link.opens), await kit.toolName(link.opens.toolId) ?? workspace);
      }
      return send(res, 200, joinAlreadyInHtml(workspace, { signedInAs: member.email, openHref: home }));
    }
    const back = `/l/team/${token}`;
    const signInHref = `/api/auth/login?returnTo=${encodeURIComponent(link?.opens ? back : '/')}`;
    const reason = refusalOf(standing);
    if (!link || reason) {
      const r = await refused(link, link?.id ?? '', reason ?? 'gone');
      return send(res, reason === 'full' ? 409 : 410, joinClosedHtml(workspace, r, signInHref));
    }
    const { nonce, cookie } = kit.formToken(req);
    send(res, opts.status ?? 200, joinPageHtml({
      workspace, inviter: await nameOf(link), tool: link.opens ? await kit.toolName(link.opens.toolId) : null, expiresAt: link.expiresAt, now: Date.now(),
    }, {
      token, csrf: nonce, choices: choices(), signInHref, workAccount: workAccount(),
      password: kit.providers().some((p) => p.kind === 'password'),
      ...(inAppBrowser(String(req.headers['user-agent'] ?? '')) ? { inAppUrl: joinPageUrl(config.instance.baseUrl, token) } : {}),
      ...(opts.expired ? { expired: true } : {}),
    }), [cookie]);
  };
  const workAccount = (): boolean => policy().domains.length > 0 || !!config.idp.hostedDomain;

  router.add('GET', '/l/team/:token', (req, res, ctx) => showPage(req, res, ctx.params.token ?? ''));

  router.add('POST', '/api/auth/join', async (req, res) => {
    const form = await kit.readForm(req);
    if (!form) return sendError(res, 415, 'UNSUPPORTED_MEDIA_TYPE', 'send the form');
    const token = form.get('token');
    const choice = choices().find((c) => c.idp === form.get('idp'));
    const guest = kit.readGuestStart(token);
    if (guest) {
      const link = await store.getJoinLink(guest.link);
      if (choice && link && kit.formTokenOk(req, form.get('csrf')) && !refusalOf(await standingOf(link))) {
        return kit.startSignIn(req, res, { idpId: choice.idp, returnTo: guest.back, joinLinkId: link.id });
      }
      res.writeHead(303, { location: guest.back, 'cache-control': 'no-store', 'referrer-policy': 'strict-origin' });
      return void res.end();
    }
    if (!kit.formTokenOk(req, form.get('csrf'))) return showPage(req, res, token, { status: 403, expired: true });
    const link = await load(token);
    // Signed in, closed since the page was drawn, or no such sign-in: the page as it is now.
    if (!link || !choice || await kit.memberOf(req) || refusalOf(await standingOf(link))) return showPage(req, res, token);
    await kit.startSignIn(req, res, { idpId: choice.idp, returnTo: link.opens ? `/l/team/${token}` : '/', joinLinkId: link.id });
  });

  // ── a verified sign-in that came through a link ───────────────────────────
  const claim: JoinLinks['claim'] = async (id, who) => {
    const link = await store.getJoinLink(id);
    if (!link) return refused(null, id, 'gone');
    const closed = refusalOf(await standingOf(link));
    if (closed) return refused(link, id, closed);
    const own = who.email.trim().toLowerCase();
    const addresses = [...new Set([own, ...(who.invitationEmails ?? []).map((e) => e.trim().toLowerCase())])].filter(Boolean);
    // An address counts as held when an account signs in with it or has proved it.
    for (const a of addresses) if ((await store.findUsersByEmail(a)).length || (await store.findUsersByVerifiedEmail(a)).length) return refused(link, id, 'has-account');
    // Someone who joined before under one of these addresses had an account, and
    // a link never undoes a decision to end it. Erasing an account takes its
    // invitations along, so an erased person may join again.
    const before = await store.invitationsEverFor(addresses);
    if (before.some((i) => i.acceptedUserId)) return refused(link, id, 'access-ended');
    // A partner's people join their programme, which an invite link would skip.
    if (before.some((i) => i.groups.some(reservedGroupName))) return refused(link, id, 'ask');
    const partners = new Set((await store.listPartnerDomains()).map((d) => d.domain));
    for (const a of addresses) if (partners.has(domainOfEmail(a)) || (await store.listMemberships({ id: '', email: a })).length) return refused(link, id, 'ask');
    // The domains read the sign-in's own address and nothing else, as admission
    // does (iam/admission.ts): a second address on a personal account may be one
    // the person no longer has.
    if (!inviteDomainAllowed(own, policy())) return refused(link, id, 'domain', own);
    // The place is theirs from here, so a link that ends while the sign-in is
    // being written down must not end their invitation with it.
    const now = Date.now();
    const until = new Date(Math.max(Date.parse(link.expiresAt), now + CLAIM_GRACE)).toISOString();
    const taken = await store.claimJoinLink(id, { invitationId: `inv_${randomId(10)}`, email: own, at: new Date(now).toISOString(), until });
    if (!taken.ok) return taken.reason === 'invited' ? null : refused(link, id, taken.reason);
    await kit.audit('anonymous', 'invite-link.join', `invite-link:${id}`, {
      invitationId: taken.invitation.id, email: own, joined: taken.link.joined, maxPeople: taken.link.maxPeople ?? null,
    });
    return null;
  };

  return {
    create, revoke, claim,
    guestPart: async (req, id, back) => {
      const link = await store.getJoinLink(id);
      if (!link || refusalOf(await standingOf(link))) return null;
      const { nonce, cookie } = kit.formToken(req);
      return { html: joinButtons(choices(), '/api/auth/join', { token: kit.mintGuestStart({ link: id, back }), csrf: nonce }), cookie };
    },
    accessEnded: async (id) => refused(await store.getJoinLink(id), id, 'access-ended'),
  };
}
