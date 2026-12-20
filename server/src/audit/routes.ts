// SPDX-License-Identifier: MPL-2.0
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createRouter, sendError, sendJson, type Handler } from '../api/router.ts';
import { b64u, b64uDecode, openSecret, randomId, sealSecret } from '../lib/crypto.ts';
import type { Role } from '../rbac/evaluate.ts';
import type { Store, UserRecord } from '../store/types.ts';
import { investigate, InvestigationError, teamFilters, type Snapshot } from './team-audit.ts';

interface Dependencies {
  store: Store;
  secret: string;
  macKey: string;
  auditDays: number;
  exportsEnabled: boolean;
  auditSessionUpdates?: boolean;
  now?: () => number;
  requireAction(req: IncomingMessage, res: ServerResponse, action: string): Promise<UserRecord | null>;
}
interface Download { snapshot: Snapshot; pins: string[]; reference: string; expires: number }

export function registerTeamAuditRoutes(router: ReturnType<typeof createRouter>, deps: Dependencies) {
  const { store, secret, macKey, auditDays, exportsEnabled, now = Date.now } = deps;
  // A shared incident identifies a cut of the chain, never a permission or
  // cached reader's results. Download links are additionally person-bound.
  const seal = (value: unknown, purpose: string) => b64u(sealSecret(JSON.stringify(value), secret, 'team-audit/v1/' + purpose));
  function open<T>(token: string | null, purpose: string): T {
    try {
      if (!token || token.length > 8192 || !/^[\w-]+$/.test(token)) throw new Error();
      return JSON.parse(openSecret(b64uDecode(token), secret, 'team-audit/v1/' + purpose));
    } catch { throw new InvestigationError(400, 'Invalid incident link. Start a new search.'); }
  }
  const handle = (operation: 'timeline' | 'issue' | 'download'): Handler => async (req, res, { url }) => {
    try {
      const reader = await deps.requireAction(req, res, 'audit.export');
      if (!reader) return;
      if (operation !== 'timeline' && !exportsEnabled) return sendError(res, 403, 'EXPORT_DISABLED', 'Incident exports are disabled.');
      const params = url.searchParams;
      const purpose = 'download/' + reader.id;
      const download = operation === 'download' ? open<Download>(params.get('link'), purpose) : null;
      if (download && now() >= download.expires) throw new InvestigationError(410, 'Report link expired. Generate a new link.');
      const snapshotToken = params.get('snapshot');
      const input = download?.snapshot ?? (snapshotToken || operation === 'issue' ? open<Snapshot>(snapshotToken, 'snapshot') : teamFilters(params));
      const result = await investigate(store, { userId: reader.id, role: reader.role as Role, groups: reader.groups },
        input, { now: now(), macKey, auditDays, auditSessionUpdates: deps.auditSessionUpdates });
      const { events, coverage, snapshot, state } = result;
      const filters = snapshot.filters;
      const pins = download?.pins ?? params.getAll('pin').slice(0, 20);
      const pinned = events.filter(e => pins.includes(e.id));
      if (operation === 'timeline') {
        const limit = Math.min(200, Math.max(1, Math.floor(Number(params.get('limit')) || 50)));
        const token = snapshotToken || seal(snapshot, 'snapshot');
        const cursor = params.get('cursor');
        const after = cursor ? open<string>(cursor, 'cursor/' + token) : null;
        const offset = after ? events.findIndex(e => e.id === after) + 1 : 0;
        if (cursor && !offset) throw new InvestigationError(410, 'This page is unavailable. Reopen the incident.');
        const page = events.slice(offset, offset + limit);
        const next = offset + limit < events.length ? seal(page.at(-1)!.id, 'cursor/' + token) : null;
        return sendJson(res, 200, { filters, coverage, state, pinned, snapshot: token, events: page, next, exportsEnabled });
      }
      const reference = download?.reference ?? 'incident_' + randomId(10);
      const generated = now();
      if (download && generated >= download.expires) throw new InvestigationError(410, 'Report link expired. Generate a new link.');
      const at = new Date(generated).toISOString();
      await store.appendAudit({ actor: 'user:' + reader.id, action: download ? 'audit.report.download' : 'audit.report.issue',
        subject: 'report:' + reference, at, payload: { teams: filters.teams, mode: filters.mode, since: filters.since, until: filters.until } });
      if (!download) {
        const expires = now() + 5 * 60_000;
        const link = seal({ reference, snapshot, pins: pinned.map(e => e.id), expires }, purpose);
        return sendJson(res, 200, { reference, expiresAt: new Date(expires).toISOString(), href: '/api/v1/audit/team/report?link=' + link });
      }
      sendJson(res, 200, { reference, generatedAt: at, filters, coverage, state, pinned, events }, {
        'content-disposition': 'attachment; filename="' + reference + '.json"', 'cache-control': 'private, no-store',
      });
    } catch (error) {
      if (error instanceof InvestigationError) {
        const code = error.status === 410 ? 'EXPIRED' : error.status === 403 ? 'FORBIDDEN' : error.status === 400 ? 'INVALID_INPUT' : 'UNAVAILABLE';
        return sendError(res, error.status, code, error.message);
      }
      sendError(res, 503, 'UNAVAILABLE', 'The investigation service is unavailable. Try again.');
    }
  };
  router.add('GET', '/api/v1/audit/team', handle('timeline'), { delivery: 'person-private' });
  router.add('POST', '/api/v1/audit/team/report', handle('issue'));
  router.add('GET', '/api/v1/audit/team/report', handle('download'), { delivery: 'person-private' });
}
