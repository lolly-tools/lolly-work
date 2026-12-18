// SPDX-License-Identifier: MPL-2.0
import { randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import { readBrowsePresence, type BrowsePresence } from '@lolly-tools/core/collab-browse-v1';
import {
  fenceWorkspacePeersForRecipient,
  peerColor,
  validateSenderBrowse,
  type WorkspaceActivityEvent,
  type WorkspacePeerSnapshot,
  type WorkspacePresenceRegistry,
  type WorkspaceThreadEvent,
} from '../agents/presence-bridge.ts';
import { sessionKeys, type InstanceConfig, type Secrets } from '../config/instance.ts';
import { resolveMember } from '../iam/member.ts';
import { nameWithoutEmail } from '../projects/sharing.ts';
import { accessibleNotices } from '../inbox/comment-notices.ts';
import { randomId } from '../lib/crypto.ts';
import { parseBoundedJson } from '../lib/safe-json.ts';
import { isViewAsUpgrade } from '../programmes/view-as.ts';
import { evaluate, type Role } from '../rbac/evaluate.ts';
import { effectiveProjectAccess } from '../rbac/project-access.ts';
import type { Store, UserRecord } from '../store/types.ts';
import { CLOSE, isAllowedOrigin, PING_INTERVAL_MS, PONG_MISSES } from './gateway.ts';
import {
  CONNECTS_PER_USER_PER_MIN,
  JOIN_TIMEOUT_MS,
  MAX_BUFFERED_BYTES,
  MAX_MESSAGE_BYTES,
  MAX_SOCKETS,
  MAX_SOCKETS_PER_USER,
  MAX_TICKETS,
  SOCKET_TICKET_TTL_MS,
} from './limits.ts';
import type { SessionPresenceSnapshot } from './rooms.ts';
import { SOCKET_TICKET_PREFIX } from './socket-tickets.ts';

export const WORKSPACE_WS_PATH = '/ws/workspace';
export const WORKSPACE_SOCKET_PROTOCOL = 'lolly-workspace-v1';
export const BROWSE_FRAMES_PER_SEC = 15;
const BROWSE_FLOOD_PER_SEC = 120;

export type WorkspaceServerFrame =
  | { t: 'welcome'; you: { id: string; name: string; color: string }; peers: WorkspacePeerSnapshot[] }
  | { t: 'peer-update'; peer: WorkspacePeerSnapshot }
  | { t: 'peer-leave'; seatId: string }
  | {
      t: 'thread-event';
      projectId: string | null;
      subjectKind: string;
      subjectId: string;
      threadId: string;
      revision: number;
    }
  | { t: 'activity-event'; projectId: string; eventId: string; action: string; at: string }
  | { t: 'inbox-badge'; unread: number }
  | { t: 'pong' }
  | { t: 'error'; code: string; message: string };

export interface WorkspaceGatewayDeps {
  config: InstanceConfig;
  store: Store;
  secrets: Secrets;
  presence: WorkspacePresenceRegistry;
  projectPresence?: (projectId: string) => SessionPresenceSnapshot[];
  pingIntervalMs?: number;
}

export interface WorkspaceGateway {
  issueSocketTicket(cookie: string): string | null;
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean;
  emitThreadEvent(event: WorkspaceThreadEvent): void;
  emitActivityEvent(event: WorkspaceActivityEvent): void;
  refreshInboxBadge(userId: string): void;
  seats(): number;
  close(): void;
}

class SlidingRate {
  private readonly stamps: number[];
  private readonly limit: number;
  private readonly windowMs: number;
  private idx = 0;
  constructor(limit: number, windowMs = 1000) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.stamps = new Array<number>(limit).fill(0);
  }
  hit(now: number): boolean {
    const oldest = this.stamps[this.idx] ?? 0;
    if (oldest !== 0 && now - oldest < this.windowMs) return false;
    this.stamps[this.idx] = now;
    this.idx = (this.idx + 1) % this.limit;
    return true;
  }
}

function isWorkspacePath(rawUrl: string | undefined): boolean {
  try {
    const pathname = new URL(rawUrl ?? '/', 'http://local').pathname;
    return pathname === WORKSPACE_WS_PATH;
  } catch {
    return false;
  }
}

export async function computeUnreadBadge(
  store: Store,
  config: InstanceConfig,
  user: UserRecord,
): Promise<number> {
  const [notices, dmThreads, dmReads] = await Promise.all([
    accessibleNotices({ store, config }, user),
    store.listParticipantSocialThreads(`user:${user.id}`),
    store.readSocialThreadReads(user.id, null),
  ]);
  let unreadDms = 0;
  for (const thread of dmThreads) {
    const readAt = dmReads[thread.id];
    const readMs = readAt ? Date.parse(readAt) : 0;
    const latestOther = [...thread.messages]
      .reverse()
      .find((m) => !m.deletedAt && m.authorId !== user.id);
    if (latestOther && Date.parse(latestOther.createdAt) > readMs) {
      unreadDms++;
    }
  }
  return notices.length + unreadDms;
}

export function createWorkspaceGateway(deps: WorkspaceGatewayDeps): WorkspaceGateway {
  const { config, store, secrets, presence } = deps;
  const sessionVerify = sessionKeys(secrets);
  const pingIntervalMs = deps.pingIntervalMs ?? PING_INTERVAL_MS;
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });

  const tickets = new Map<string, { cookie: string; expires: number }>();
  const sweepTickets = () => {
    const t = Date.now();
    for (const [k, v] of tickets) if (v.expires <= t) tickets.delete(k);
  };
  const issueSocketTicket = (cookie: string): string | null => {
    sweepTickets();
    for (const [k, v] of tickets) if (v.cookie === cookie) tickets.delete(k);
    if (tickets.size >= MAX_TICKETS) return null;
    const token = randomBytes(32).toString('hex');
    tickets.set(token, { cookie, expires: Date.now() + SOCKET_TICKET_TTL_MS });
    return token;
  };
  const consumeTicket = (header: string): string | null => {
    sweepTickets();
    const parts = header.split(',').map((s) => s.trim());
    if (parts.length !== 2 || parts[0] !== WORKSPACE_SOCKET_PROTOCOL || !parts[1]?.startsWith(SOCKET_TICKET_PREFIX)) {
      return null;
    }
    const token = parts[1].slice(SOCKET_TICKET_PREFIX.length);
    const found = tickets.get(token);
    if (!found) return null;
    tickets.delete(token);
    return found.cookie;
  };

  interface LiveSeat {
    seatId: string;
    ws: WebSocket;
    cookie: string;
    user: UserRecord;
    color: string;
    joined: boolean;
    away: boolean;
    browse?: BrowsePresence;
    subscribedProjectIds: Set<string> | null;
    visiblePeers: Map<string, string>;
    send(frame: WorkspaceServerFrame): void;
  }

  const seats = new Map<string, LiveSeat>();
  const socketsPerUser = new Map<string, number>();
  const connectCounts = new Map<string, { start: number; count: number }>();
  let closing = false;

  const allowConnectRate = (userId: string): boolean => {
    if (connectCounts.size > 4096) connectCounts.clear();
    const now = Date.now();
    const prev = connectCounts.get(userId);
    if (!prev || now - prev.start >= 60_000) {
      connectCounts.set(userId, { start: now, count: 1 });
      return true;
    }
    prev.count += 1;
    return prev.count <= CONNECTS_PER_USER_PER_MIN;
  };

  const toSeatSnapshot = (seat: LiveSeat): WorkspacePeerSnapshot => ({
    seatId: seat.seatId,
    id: seat.user.id,
    name: nameWithoutEmail(seat.user),
    color: seat.color,
    kind: 'person',
    away: seat.away,
    ...(seat.browse ? { browse: seat.browse } : {}),
  });

  const refuse = (socket: Duplex, status: number, code: string, message?: string): void => {
    const body = message ? `${code}\n${message}\n` : `${code}\n`;
    socket.write(
      `HTTP/1.1 ${status} ${code}\r\n` +
        'connection: close\r\n' +
        'content-type: text/plain; charset=utf-8\r\n' +
        `content-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    );
    socket.destroy();
  };

  let reconciling = Promise.resolve();
  const scheduleReconcile = () => {
    reconciling = reconciling
      .then(async () => {
        const joined = [...seats.values()].filter((s) => s.joined && s.ws.readyState === WebSocket.OPEN);
        for (const recipient of joined) {
          const peers = await fenceWorkspacePeersForRecipient({
            store,
            recipient: recipient.user,
            presence,
            projectPresence: deps.projectPresence,
            excludeSeatId: recipient.seatId,
            subscribedProjectIds: recipient.subscribedProjectIds,
          });
          if (recipient.ws.readyState !== WebSocket.OPEN) continue;
          const nextMap = new Map<string, WorkspacePeerSnapshot>();
          for (const p of peers) nextMap.set(p.seatId, p);
          for (const [oldSeatId] of recipient.visiblePeers) {
            if (!nextMap.has(oldSeatId)) {
              recipient.visiblePeers.delete(oldSeatId);
              recipient.send({ t: 'peer-leave', seatId: oldSeatId });
            }
          }
          for (const [peerSeatId, snap] of nextMap) {
            const serialized = JSON.stringify(snap);
            if (recipient.visiblePeers.get(peerSeatId) !== serialized) {
              recipient.visiblePeers.set(peerSeatId, serialized);
              recipient.send({ t: 'peer-update', peer: snap });
            }
          }
        }
      })
      .catch(() => {});
  };

  const unsubscribeAgent = presence.onAgentChange((change) => {
    if (change.type === 'leave') {
      for (const recipient of seats.values()) {
        if (recipient.joined && recipient.visiblePeers.delete(change.seatId)) {
          recipient.send({ t: 'peer-leave', seatId: change.seatId });
        }
      }
      return;
    }
    scheduleReconcile();
  });

  const emitThreadEvent = (event: WorkspaceThreadEvent) => {
    void (async () => {
      const joined = [...seats.values()].filter((s) => s.joined && s.ws.readyState === WebSocket.OPEN);
      if (!joined.length) return;
      const frame: WorkspaceServerFrame = {
        t: 'thread-event',
        projectId: event.projectId,
        subjectKind: event.subjectKind,
        subjectId: event.subjectId,
        threadId: event.threadId,
        revision: event.revision,
      };
      if (event.projectId === null) {
        const participants = new Set(event.participants ?? []);
        for (const seat of joined) {
          if (participants.has(`user:${seat.user.id}`)) {
            seat.send(frame);
          }
        }
        return;
      }
      const [project, grants, session] = await Promise.all([
        store.getProject(event.projectId),
        store.listGrants(),
        event.subjectKind === 'session' ? store.getSession(event.subjectId) : Promise.resolve(null),
      ]);
      if (!project) return;
      for (const seat of joined) {
        if (seat.subscribedProjectIds && !seat.subscribedProjectIds.has(project.id)) continue;
        const membership = await store.getProjectMember(project.id, seat.user.id);
        if (effectiveProjectAccess(seat.user, project, membership, grants) === 'none') continue;
        if (event.subjectKind === 'session') {
          if (!session || session.deletedAt || session.projectId !== project.id) continue;
          const principal = { userId: seat.user.id, groups: seat.user.groups, role: seat.user.role as Role };
          if (!evaluate(principal, 'session.view', [`session:${session.id}`, `project:${project.id}`, '*'], grants)) {
            continue;
          }
        }
        seat.send(frame);
      }
    })().catch(() => {});
  };

  const emitActivityEvent = (event: WorkspaceActivityEvent) => {
    void (async () => {
      const joined = [...seats.values()].filter((s) => s.joined && s.ws.readyState === WebSocket.OPEN);
      if (!joined.length) return;
      const [project, grants] = await Promise.all([store.getProject(event.projectId), store.listGrants()]);
      if (!project) return;
      const frame: WorkspaceServerFrame = {
        t: 'activity-event',
        projectId: event.projectId,
        eventId: event.eventId,
        action: event.action,
        at: event.at,
      };
      for (const seat of joined) {
        if (seat.subscribedProjectIds && !seat.subscribedProjectIds.has(project.id)) continue;
        const membership = await store.getProjectMember(project.id, seat.user.id);
        if (effectiveProjectAccess(seat.user, project, membership, grants) === 'none') continue;
        seat.send(frame);
      }
    })().catch(() => {});
  };

  const refreshInboxBadge = (userId: string) => {
    void (async () => {
      const matching = [...seats.values()].filter(
        (s) => s.joined && s.user.id === userId && s.ws.readyState === WebSocket.OPEN,
      );
      if (!matching.length) return;
      const user = await store.getUser(userId);
      if (!user || user.disabledAt) return;
      const unread = await computeUnreadBadge(store, config, user);
      for (const seat of matching) seat.send({ t: 'inbox-badge', unread });
    })().catch(() => {});
  };

  presence.attachGateway({
    listHumanSeats: () =>
      [...seats.values()]
        .filter((s) => s.joined && s.ws.readyState === WebSocket.OPEN)
        .map(toSeatSnapshot),
    issueSocketTicket,
    emitThreadEvent,
    emitActivityEvent,
    refreshInboxBadge,
  });

  const admit = async (req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> => {
    const rawProtocols = req.headers['sec-websocket-protocol'];
    const protocolHeader = typeof rawProtocols === 'string' ? rawProtocols.trim() : undefined;
    if (protocolHeader && protocolHeader !== WORKSPACE_SOCKET_PROTOCOL) {
      const cookie = consumeTicket(protocolHeader);
      if (!cookie) return refuse(socket, 401, 'UNAUTHORIZED');
      req.headers.cookie = cookie;
      req.headers['sec-websocket-protocol'] = WORKSPACE_SOCKET_PROTOCOL;
    } else {
      if (rawProtocols !== undefined && protocolHeader !== WORKSPACE_SOCKET_PROTOCOL) {
        return refuse(socket, 401, 'UNAUTHORIZED');
      }
      if (!isAllowedOrigin(req.headers.origin, config.instance, config.dev.enabled, req.headers.host)) {
        return refuse(socket, 403, 'FORBIDDEN_ORIGIN');
      }
    }

    const cookie = req.headers.cookie;
    const user = await resolveMember(store, cookie, sessionVerify);
    if (!user || !cookie || user.id.startsWith('svc_')) {
      return refuse(socket, 401, 'UNAUTHORIZED');
    }
    if (seats.size >= MAX_SOCKETS) return refuse(socket, 503, 'BUSY');
    if ((socketsPerUser.get(user.id) ?? 0) >= MAX_SOCKETS_PER_USER) {
      return refuse(socket, 429, 'TOO_MANY_CONNECTIONS');
    }
    if (!allowConnectRate(user.id)) {
      return refuse(socket, 429, 'TOO_MANY_CONNECTIONS');
    }
    if (closing) return refuse(socket, 503, 'SHUTTING_DOWN');

    wss.handleUpgrade(req, socket, head, (ws) => {
      const seatId = `ws_${randomId(8)}`;
      const send = (frame: WorkspaceServerFrame) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        if (ws.bufferedAmount > MAX_BUFFERED_BYTES) {
          ws.terminate();
          return;
        }
        ws.send(JSON.stringify(frame));
      };
      const seat: LiveSeat = {
        seatId,
        ws,
        cookie,
        user,
        color: peerColor(user.id),
        joined: false,
        away: false,
        subscribedProjectIds: null,
        visiblePeers: new Map(),
        send,
      };
      seats.set(seatId, seat);
      socketsPerUser.set(user.id, (socketsPerUser.get(user.id) ?? 0) + 1);

      const browseRate = new SlidingRate(BROWSE_FRAMES_PER_SEC, 1000);
      const floodRate = new SlidingRate(BROWSE_FLOOD_PER_SEC, 1000);
      let queue = Promise.resolve();
      let pongMisses = 0;

      ws.on('pong', () => {
        pongMisses = 0;
      });

      const joinTimer = setTimeout(() => {
        if (!seat.joined) ws.close(CLOSE.JOIN_TIMEOUT, 'join expected');
      }, JOIN_TIMEOUT_MS);
      joinTimer.unref();

      const heartbeat = setInterval(() => {
        if (ws.readyState !== WebSocket.OPEN) return;
        if (pongMisses >= PONG_MISSES) {
          ws.terminate();
          return;
        }
        pongMisses++;
        try {
          ws.ping();
        } catch {
          ws.terminate();
          return;
        }
        void (async () => {
          const refreshed = await resolveMember(store, seat.cookie, sessionVerify);
          if (!refreshed || refreshed.id !== seat.user.id || refreshed.id.startsWith('svc_')) {
            ws.close(CLOSE.UNAUTHORIZED, 'this session is no longer valid');
            return;
          }
          seat.user = refreshed;
          if (seat.browse) {
            const checked = await validateSenderBrowse(store, refreshed, seat.browse);
            if (!checked) {
              delete seat.browse;
              scheduleReconcile();
            }
          }
        })().catch(() => {});
      }, pingIntervalMs);
      heartbeat.unref();

      ws.on('message', (data) => {
        let parsed: unknown;
        try {
          parsed = parseBoundedJson(String(data));
        } catch {
          ws.close(CLOSE.PROTOCOL, 'frames are JSON');
          return;
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          ws.close(CLOSE.PROTOCOL, 'frames are objects');
          return;
        }
        const msg = parsed as Record<string, unknown>;
        switch (msg.t) {
          case 'ping':
            send({ t: 'pong' });
            break;
          case 'join':
            queue = queue
              .then(async () => {
                if (seat.joined) {
                  ws.close(CLOSE.PROTOCOL, 'already joined');
                  return;
                }
                if (msg.v !== undefined && msg.v !== 1) {
                  ws.close(CLOSE.PROTOCOL, 'unsupported workspace version');
                  return;
                }
                const fresh = await resolveMember(store, seat.cookie, sessionVerify);
                if (!fresh || fresh.id !== seat.user.id) {
                  ws.close(CLOSE.UNAUTHORIZED, 'this session is no longer valid');
                  return;
                }
                seat.user = fresh;
                seat.color = peerColor(fresh.id, msg.color);
                seat.joined = true;
                const peers = await fenceWorkspacePeersForRecipient({
                  store,
                  recipient: fresh,
                  presence,
                  projectPresence: deps.projectPresence,
                  excludeSeatId: seat.seatId,
                  subscribedProjectIds: seat.subscribedProjectIds,
                });
                if (ws.readyState !== WebSocket.OPEN) return;
                for (const p of peers) seat.visiblePeers.set(p.seatId, JSON.stringify(p));
                send({
                  t: 'welcome',
                  you: { id: fresh.id, name: nameWithoutEmail(fresh), color: seat.color },
                  peers,
                });
                const unread = await computeUnreadBadge(store, config, fresh);
                send({ t: 'inbox-badge', unread });
                scheduleReconcile();
              })
              .catch(() => {});
            break;
          case 'subscribe':
            queue = queue
              .then(async () => {
                if (!seat.joined) {
                  send({ t: 'error', code: 'NOT_JOINED', message: 'join before subscribing' });
                  return;
                }
                if (msg.projectIds === undefined || msg.projectIds === null) {
                  seat.subscribedProjectIds = null;
                } else if (Array.isArray(msg.projectIds) && msg.projectIds.length <= 200) {
                  seat.subscribedProjectIds = new Set(
                    msg.projectIds.filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 128),
                  );
                } else {
                  send({ t: 'error', code: 'INVALID_INPUT', message: 'projectIds must be an array of project ids' });
                  return;
                }
                scheduleReconcile();
              })
              .catch(() => {});
            break;
          case 'browse': {
            if (!seat.joined) {
              send({ t: 'error', code: 'NOT_JOINED', message: 'join before sending browse presence' });
              break;
            }
            const now = Date.now();
            if (!floodRate.hit(now)) {
              ws.close(CLOSE.PRESENCE_RATE, 'browse presence rate exceeded');
              break;
            }
            if (!browseRate.hit(now)) {
              // Drop excess frames above 15 Hz without disconnecting honest pointer tracking.
              break;
            }
            const candidate = msg.presence === null ? null : readBrowsePresence(msg.presence);
            queue = queue
              .then(async () => {
                const fresh = await resolveMember(store, seat.cookie, sessionVerify);
                if (!fresh || fresh.id !== seat.user.id) {
                  ws.close(CLOSE.UNAUTHORIZED, 'this session is no longer valid');
                  return;
                }
                seat.user = fresh;
                const validated = await validateSenderBrowse(store, fresh, candidate);
                if (validated) seat.browse = validated;
                else delete seat.browse;
                scheduleReconcile();
              })
              .catch(() => {});
            break;
          }
          case 'away':
            if (!seat.joined) {
              send({ t: 'error', code: 'NOT_JOINED', message: 'join before updating away state' });
              break;
            }
            seat.away = Boolean(msg.away);
            scheduleReconcile();
            break;
          default:
            send({ t: 'error', code: 'UNKNOWN_FRAME', message: `unknown frame type '${String(msg.t)}'` });
            break;
        }
      });

      ws.on('error', () => ws.terminate());

      ws.on('close', () => {
        clearTimeout(joinTimer);
        clearInterval(heartbeat);
        seats.delete(seatId);
        const remaining = (socketsPerUser.get(seat.user.id) ?? 1) - 1;
        if (remaining > 0) socketsPerUser.set(seat.user.id, remaining);
        else socketsPerUser.delete(seat.user.id);
        for (const recipient of seats.values()) {
          if (recipient.joined && recipient.visiblePeers.delete(seatId)) {
            recipient.send({ t: 'peer-leave', seatId });
          }
        }
      });
    });
  };

  return {
    issueSocketTicket,
    handleUpgrade(req, socket, head) {
      if (!isWorkspacePath(req.url)) return false;
      if (isViewAsUpgrade(req)) {
        try {
          refuse(socket, 403, 'VIEWING_AS', 'Not while viewing as a partner.');
        } catch {
          socket.destroy();
        }
        return true;
      }
      try {
        socket.on('error', () => undefined);
        void admit(req, socket, head).catch(() => {
          try {
            refuse(socket, 500, 'INTERNAL');
          } catch {
            socket.destroy();
          }
        });
      } catch {
        socket.destroy();
      }
      return true;
    },
    emitThreadEvent,
    emitActivityEvent,
    refreshInboxBadge,
    seats: () => seats.size,
    close() {
      closing = true;
      unsubscribeAgent();
      presence.attachGateway(null);
      tickets.clear();
      for (const seat of seats.values()) {
        seat.ws.close(CLOSE.GOING_AWAY, 'server closing');
      }
      seats.clear();
      wss.close();
    },
  };
}
