/** Live co-editing invites and nearby people. */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AgentEventsHub } from '../../agents/events-hub.ts';
import type { WorkspacePresenceRegistry } from '../../agents/presence-bridge.ts';
import { createProjectRequests } from '../../agents/project-requests.ts';
import type { AuditEvent, AuditEventBody } from '../../audit/chain.ts';
import {
  INVITEE_LIMIT, buildInviteMessage, eligibleInvitees, mayJoinSession, normalizeQuery, sessionLabel,
} from '../../collab/invites.ts';
import type { NearbyRegistry } from '../../collab/nearby.ts';
import { registerCommentRoutes } from '../../comments/routes.ts';
import { type InstanceConfig, sessionKeys } from '../../config/instance.ts';
import { displayName, resolveMember } from '../../iam/member.ts';
import type { PeopleNotifier } from '../../notify/people.ts';
import { clientIp } from '../../observability/rate-limit.ts';
import { readToolInputs } from '../../policy/tool-inputs.ts';
import { type Grant, type Role, mayEditCollab, mayJoinCollab } from '../../rbac/evaluate.ts';
import { type ProjectAccess, accessAtLeast } from '../../rbac/project-access.ts';
import type { ProjectRecord, SessionRecord, Store, UserRecord } from '../../store/types.ts';
import { registerHistoryRoutes } from '../../versions/history.ts';
import { registerVersionRoutes } from '../../versions/routes.ts';
import type { AppDeps } from '../app.ts';
import { createRouter, readJson, sendError, sendJson } from '../router.ts';

/** What these routes use from the rest of the app (api/app.ts puts it together). */
export interface CollabRoutesWiring {
  readonly store: Store;
  readonly projectAccessOf: (user: UserRecord, project: ProjectRecord, grants?: Grant[]) => Promise<ProjectAccess>;
  readonly router: ReturnType<typeof createRouter>;
  readonly sessionVerify: ReturnType<typeof sessionKeys>;
  readonly deps: AppDeps;
  readonly config: InstanceConfig;
  readonly memberOf: (req: IncomingMessage) => Promise<UserRecord | null>;
  readonly audit: (actor: string, action: string, subject: string, payload?: Record<string, unknown>) => Promise<AuditEvent>;
  readonly people: PeopleNotifier;
  readonly workspacePresence: WorkspacePresenceRegistry;
  readonly agentEventsHub: AgentEventsHub;
  readonly auditBody: (actor: string, action: string, subject: string, payload?: Record<string, unknown>) => AuditEventBody;
  readonly agentRequests: ReturnType<typeof createProjectRequests>;
  readonly nearby: NearbyRegistry | undefined;
  readonly requireAction: (req: IncomingMessage, res: ServerResponse, action: string, resources?: string[]) => Promise<UserRecord | null>;
}

export function registerCollabRoutes(wiring: CollabRoutesWiring) {
  const { store, projectAccessOf, router, sessionVerify, deps, config, memberOf, audit, people, workspacePresence, agentEventsHub, auditBody, agentRequests, nearby, requireAction } = wiring;

  // ── live collab invites (plans/14 §6, OSS plans/100 §7 item 9) ────────────
  // Two routes, one rule: an invite may only name someone the ws gateway would
  // already admit to that session's room (collab/invites.ts `mayJoinSession`,
  // over the same `canSeeProject` the gateway and `GET /sessions/:id` use). The
  // autocomplete and the POST validate against the SAME function, so a client
  // that skips the search cannot invite anyone the search would have hidden.

  /** The session read gate both routes open with, in the gateway `admit`'s own
   *  order - so a caller sees the same status for the same session whether they
   *  ask over HTTP or open a socket. Takes an ALREADY-RESOLVED member, so the
   *  POST can authenticate before it reads a body. Returns null having answered. */
  const collabSessionFor = async (
    res: ServerResponse, user: UserRecord, sessionId: string | null,
  ): Promise<{ session: SessionRecord; project: ProjectRecord; access: ProjectAccess } | null> => {
    if (!sessionId) {
      sendError(res, 400, 'INVALID_INPUT', 'sessionId required');
      return null;
    }
    const session = await store.getSession(sessionId);
    if (!session) {
      sendError(res, 404, 'NOT_FOUND', 'no such session');
      return null;
    }
    const project = await store.getProject(session.projectId);
    const access = project ? await projectAccessOf(user, project) : 'none';
    if (!project || access === 'none') {
      sendError(res, 403, 'FORBIDDEN', 'you cannot see this session');
      return null;
    }
    if (session.deletedAt) {
      sendError(res, 410, 'SESSION_DELETED', 'this session was deleted');
      return null;
    }
    return { session, project, access };
  };

  router.add('POST', '/api/v1/collab/sessions/:id/socket-ticket', async (req, res, ctx) => {
    const cookie = req.headers.cookie;
    const user = await resolveMember(store, cookie, sessionVerify);
    if (!user || !cookie) return sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
    if (!deps.collabSocketTicket || deps.liveCollab === false) return sendError(res, 501, 'UNAVAILABLE', 'native collaboration is not available');
    const gate = await collabSessionFor(res, user, ctx.params.id ?? null);
    if (!gate) return;
    const grants = await store.listGrants();
    if (!mayJoinCollab({ userId: user.id, groups: user.groups, role: user.role as Role }, grants)) {
      return sendError(res, 403, 'FORBIDDEN', 'collaboration is not available');
    }
    const ticket = deps.collabSocketTicket(cookie, gate.session.id);
    if (!ticket) return sendError(res, 429, 'BUSY', 'try again shortly');
    res.setHeader('cache-control', 'private, no-store');
    sendJson(res, 200, { ticket });
  });

  registerCommentRoutes(router, { config, store, memberOf, audit, sessionFor: collabSessionFor, people, roomEvents: deps.roomEvents, presence: workspacePresence, eventsHub: agentEventsHub });
  registerVersionRoutes(router, { config, store, memberOf, audit, auditBody, sessionFor: collabSessionFor, rooms: deps.versionRooms,
    toolInputs: toolId => readToolInputs(config.instance.pack, toolId) });
  registerHistoryRoutes(router, { store, memberOf, delegated: req => !!agentRequests.principal(req) });

  // Invite autocomplete. Read-access only - an OBSERVER may look up who else
  // could watch, which is the same disclosure they already get from the room's
  // presence roster on join. Never the directory: only principals eligible for
  // THIS session's project, prefix-matched, capped, self excluded, no emails
  // (the `GET /api/v1/approvals/approvers` disclosure, one surface over).
  router.add('GET', '/api/v1/collab/invitees', async (req, res, ctx) => {
    const user = await memberOf(req);
    if (!user) return sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
    const gate = await collabSessionFor(res, user, ctx.url.searchParams.get('sessionId'));
    if (!gate) return;
    const q = normalizeQuery(ctx.url.searchParams.get('q'));
    const [users, grants, memberships] = await Promise.all([
      store.listUsers(), store.listGrants(), store.listProjectMembers(gate.project.id),
    ]);
    const { invitees, truncated } = eligibleInvitees({
      users, grants, project: gate.project, memberships, callerId: user.id, q,
    });
    sendJson(res, 200, { sessionId: gate.session.id, q, limit: INVITEE_LIMIT, invitees, truncated });
  });

  // Invite someone into the room. Requires the WRITE right - `mayEditCollab`,
  // the one function the gateway's writer/observer split and the org-config
  // `can['collab.edit']` bit also call, so an observer cannot recruit writers
  // into a room they may only watch, and the three surfaces cannot drift.
  router.add('POST', '/api/v1/collab/invites', async (req, res) => {
    const user = await memberOf(req);
    if (!user) return sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
    const body = (await readJson(req)) as { sessionId?: string; userId?: string } | null;
    const gate = await collabSessionFor(res, user, typeof body?.sessionId === 'string' ? body.sessionId : null);
    if (!gate) return;
    const grants = await store.listGrants();
    // A viewer on the project watches a room; only an editor may invite, as
    // only an editor may write (plans/74).
    if (!mayEditCollab({ userId: user.id, groups: user.groups, role: user.role as Role }, grants)
      || !accessAtLeast(gate.access, 'editor')) {
      return sendError(res, 403, 'FORBIDDEN', 'collab.edit required to invite');
    }
    if (!body?.userId || typeof body.userId !== 'string') return sendError(res, 400, 'INVALID_INPUT', 'userId required');
    const invitee = (await store.listUsers()).find((u) => u.id === body.userId);
    const inviteeMembership = invitee ? await store.getProjectMember(gate.project.id, invitee.id) : null;
    // One code for "no such user", "cannot see this project", "not a member of
    // it" and "that's you": an ineligible id must not be a probe that tells you
    // which it was - the autocomplete is the only sanctioned way to learn who
    // exists, and it and this route resolve the SAME `mayJoinSession`, so a
    // 201-vs-400 difference can never answer a question the search hides.
    if (!invitee || invitee.id === user.id || !mayJoinSession(invitee, gate.project, grants, inviteeMembership)) {
      return sendError(res, 400, 'INVITEE_NOT_ELIGIBLE', 'that person cannot open this session');
    }
    const msg = buildInviteMessage({
      sessionId: gate.session.id,
      projectId: gate.session.projectId,
      toolId: gate.session.toolId,
      toolVersion: gate.session.toolVersion,
      inviteeId: invitee.id,
      inviterName: displayName(user),
      label: sessionLabel(gate.session),
      appBase: config.instance.appUrl ?? '',
    });
    // Idempotent by construction: the id is derived from (session, invitee) and
    // putMessage upserts, so a re-invite refreshes the pending row.
    await store.putMessage(msg);
    // …and CLEARS the invitee's dismissal of the previous one. Acks are
    // permanent per (messageId, userId) and delivery filters acked ids
    // unconditionally (inbox/target.ts), so without this a derived id turns
    // "dismissed once" into "never invitable to this session again": the POST
    // answers 201, the audit records an invite, and the invitee's inbox stays
    // empty forever. The invariant is "one live invite per (session, person)",
    // not "one ever" - a colleague asking to be re-invited after clearing their
    // inbox is the ordinary case, not an abuse of the idempotence.
    await store.clearAck(msg.id, invitee.id);
    await audit(`user:${user.id}`, 'collab.invite', `session:${gate.session.id}`, {
      projectId: gate.session.projectId, toolId: gate.session.toolId, invitee: invitee.id, messageId: msg.id,
    });
    sendJson(res, 201, { messageId: msg.id, sessionId: gate.session.id, userId: invitee.id });
  });

  // ── instance-mediated "nearby" (plans/26 §8, OSS plans/110 §5) ────────────
  // A browser cannot discover other devices on a network; the instance groups its
  // online members by apparent address so the invite flow can surface "likely
  // nearby" colleagues. A SORTING HINT, never an identity claim (CGNAT / VPN make
  // it approximate - the copy says "likely nearby", never "on your network").
  // Members only: both routes gate on `collab.join`, which members hold and guests
  // (whose member session is absent → requireAction 401s) do not, so guests never
  // appear and never read the list. The registry is in-memory and injected only by
  // the long-lived server, so both routes answer 501 on Vercel - where a POST and a
  // GET can hit different function instances - rather than a misleading partial list.
  // No audit: this is presence, and presence is deliberately unaudited and unstored
  // across the collab subsystem (the room's own presence map never reaches the store).
  const nearbyReady = (res: ServerResponse): NearbyRegistry | null => {
    if (!config.policy.nearby.enabled) {
      sendError(res, 404, 'NOT_FOUND', 'nearby is off for this instance');
      return null;
    }
    if (!nearby) {
      sendError(res, 501, 'NOT_IMPLEMENTED', 'nearby needs the persistent server');
      return null;
    }
    return nearby;
  };

  router.add('POST', '/api/v1/collab/nearby', async (req, res) => {
    const user = await requireAction(req, res, 'collab.join');
    if (!user) return;
    const reg = nearbyReady(res);
    if (!reg) return;
    const body = (await readJson(req)) as { visible?: boolean } | null;
    const ip = clientIp(req, config.rateLimit.trustedProxyHops);
    if (body?.visible === true) reg.setVisible(user.id, displayName(user), ip);
    else reg.clear(user.id);
    sendJson(res, 200, { visible: body?.visible === true });
  });

  router.add('GET', '/api/v1/collab/nearby', async (req, res) => {
    const user = await requireAction(req, res, 'collab.join');
    if (!user) return;
    const reg = nearbyReady(res);
    if (!reg) return;
    const ip = clientIp(req, config.rateLimit.trustedProxyHops);
    sendJson(res, 200, { members: reg.list(user.id, ip) });
  });
}
