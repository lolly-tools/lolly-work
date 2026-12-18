import type { IncomingMessage, ServerResponse } from 'node:http';
import { createRouter, readRaw, sendJson } from '../api/router.ts';
import { actionLink, esc, serverPage } from '../iam/activate-page.ts';
import { guestActor, type Principal } from '../iam/sessions.ts';
import { sha256Hex } from '../lib/crypto.ts';
import type { DesignFieldReply, FieldReplyCommit, SessionRecord, Store, UserRecord } from '../store/types.ts';
import { editableRequestFields, fieldEngine, applyFieldChanges, FieldRequestError, prepareFieldChanges, requestFields, type FieldRequest } from './design-fields.ts';
import type { VersionRoomBridge } from '../versions/restore.ts';
import { fieldForm, fieldImage, replyPage, requestTitle } from './field-form.ts';
import { utcMoment } from './guest-page.ts';
import { nameWithoutEmail } from '../projects/sharing.ts';
import type { LinkRecord } from './sign.ts';

type Http = { req: IncomingMessage; res: ServerResponse; params: Record<string,string> };
type Router = ReturnType<typeof createRouter>;
interface Deps {
  store: Store; workspace: string; headers: Record<string,string>;
  principal(req: IncomingMessage): Promise<Principal | null>;
  member(req: IncomingMessage): Promise<UserRecord | null>;
  canEdit(person: UserRecord, session: SessionRecord): Promise<boolean>;
  preview(link: LinkRecord, user: UserRecord, session: SessionRecord, value: unknown): Promise<Buffer | null>;
  canMint(user: UserRecord, session: SessionRecord): Promise<boolean>;
  stage(user: UserRecord, session: SessionRecord, reply: DesignFieldReply): Promise<{ changes: Record<string,unknown>; files: string[] }>;
  rooms?: VersionRoomBridge;
  audit(actor: string, sessionId: string, replyId: string): FieldReplyCommit['audit'];
}

const maxBytes = 4 * 1024 * 1024;
export const fieldGuestPath = (id: string) => '/api/v1/field-requests/' + encodeURIComponent(id);
export const fieldReviewPath = (id: string) => '/api/v1/sessions/' + encodeURIComponent(id) + '/field-responses';
function unavailable(): never { throw new FieldRequestError(404, 'This request is no longer available.'); }

export function mountFieldRoutes(router: Router, d: Deps): void {
  function page(res: ServerResponse, status: number, html: string) { res.writeHead(status, d.headers); res.end(html); }
  function route(method: string, path: string, run: (h: Http) => Promise<void>) {
    router.add(method, path, async (req, res, ctx) => {
      try { await run({ req, res, params: ctx.params as Record<string,string> }); }
      catch (err) {
        if (!(err instanceof FieldRequestError)) throw err;
        const retry = ctx.params.link ? fieldGuestPath(String(ctx.params.link)) : fieldReviewPath(String(ctx.params.session));
        const terminal = err.status === 404 || err.status === 410;
        const heading = err.status === 410 ? 'This request has ended' : 'Changes could not be saved';
        page(res, err.status, serverPage(d.workspace, '<p role="alert">' + esc(err.message) + '</p>' + (terminal ? '' : actionLink(retry, 'Back to the form')), heading));
      }
    }, { delivery: 'person-private' });
  }

  async function throwIfEnded(linkId: string | undefined): Promise<void> {
    if (!linkId) return;
    const link = await d.store.getLink(linkId);
    if (!link || !link.target.fieldRequest || (!link.revokedAt && link.exp * 1000 > Date.now())) return;
    const maker = await d.store.getUser(link.createdBy);
    if (maker && !maker.disabledAt) {
      const who = nameWithoutEmail(maker);
      throw new FieldRequestError(410, 'LINK_ENDED', 'This request from ' + who + ' has ended. Ask ' + who + ' for a new link.');
    }
    throw new FieldRequestError(410, 'LINK_ENDED', 'This request has ended. Ask the person who sent it for a new link.');
  }

  async function guest(h: Http) {
    const p = await d.principal(h.req);
    if (p?.kind !== 'guest' || p.guest.linkId !== h.params.link) {
      await throwIfEnded(h.params.link);
      return unavailable();
    }
    const link = await d.store.getLink(p.guest.linkId);
    if (!link || !link.target.fieldRequest || !link.target.sessionId) return unavailable();
    if (link.revokedAt || link.exp * 1000 <= Date.now()) {
      await throwIfEnded(link.id);
      return unavailable();
    }
    const [user, session] = await Promise.all([d.store.getUser(link.createdBy), d.store.getSession(link.target.sessionId)]);
    if (!session || session.deletedAt || session.toolId !== 'design' || !user || !await d.canEdit(user, session) || !await d.canMint(user, session)) return unavailable();
    return { user, session, scope: link.target.fieldRequest, link, name: p.guest.name };
  }
  async function employee(h: Http) {
    const [user, session] = await Promise.all([d.member(h.req), d.store.getSession(h.params.session!)]);
    if (!session || session.toolId !== 'design' || session.deletedAt || !user || !await d.canEdit(user, session)) return unavailable();
    return { user, session };
  }

  async function apply(user: UserRecord, session: SessionRecord, reply: DesignFieldReply, actor: string) {
    if (reply.state === 'applied') return;
    if (reply.state !== 'pending') throw new FieldRequestError(409, 'This response has already been declined.');
    const staged = await d.stage(user, session, reply);
    const receipt = { id: reply.id, files: staged.files, audit: d.audit(actor, session.id, reply.id) };
    const prepare = async (current: SessionRecord) => {
      if (!await d.canEdit(user, current)) return unavailable();
      if (actor.startsWith('guest:')) {
        const link = await d.store.getLink(reply.linkId);
        if (!link || link.revokedAt || link.exp * 1000 <= Date.now() || !await d.canMint(user, current)) return unavailable();
      }
      const inputs = await applyFieldChanges(current.inputs, reply.payload.scope, staged.changes, reply.payload.before);
      if (Buffer.byteLength(JSON.stringify(inputs)) > maxBytes) throw new FieldRequestError(413, 'The updated document is too large. Choose a smaller image.');
      return inputs;
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      const current = await d.store.getSession(session.id);
      if (!current || current.deletedAt) return unavailable();
      if (d.rooms?.applyFields && await d.store.collabLeaseActive(session.id)) {
        try {
          await d.rooms.applyFields({ sessionId: session.id, user, prepare, receipt, ...(actor.startsWith('guest:') ? { guestLinkId: reply.linkId } : {}) });
          return;
        } catch (error) {
          if ((await d.store.getDesignFieldReply(reply.id))?.state === 'applied') return;
          if (error instanceof FieldRequestError) throw error;
          if (error instanceof Error && 'code' in error && (error.code === 'RESTORE_INCOMPLETE' || error.code === 'SESSION_CHANGED')) throw new FieldRequestError(409, error.message);
          if (error instanceof Error && error.message === 'field-reply-conflict') throw new FieldRequestError(409, 'This response changed. Open the current document and try again.');
          throw error;
        }
      }
      const inputs = await prepare(current);
      const asGuest = actor.startsWith('guest:');
      const next = { ...current, inputs, rev: current.rev + 1, updatedBy: asGuest ? current.updatedBy : user.id, updatedAt: new Date().toISOString() };
      const result = await d.store.commitSessionRevision({ next, expectedRev: current.rev, fieldReply: receipt, actor,
        version: { kind: 'save', contributors: [{ kind: asGuest ? 'guest' : 'user', id: asGuest ? 'guest' : user.id, edits: 1 }] } });
      if (result.committed || (await d.store.getDesignFieldReply(reply.id))?.state === 'applied') return;
    }
    throw new FieldRequestError(409, 'The document changed. Reopen the current fields and try again.');
  }

  const guestRoute = '/api/v1/field-requests/:link';
  const reviewRoute = '/api/v1/sessions/:session/field-responses';
  route('GET', guestRoute, async h => {
    const { session, scope, link } = await guest(h);
    page(h.res, 200, await fieldForm(d.workspace, session, scope, fieldGuestPath(link.id)));
  });
  route('GET', guestRoute + '/image/:field', async h => {
    const { user, session, scope, link } = await guest(h);
    const field = (await requestFields(session.inputs, scope)).find(f => f.id === h.params.field && f.input.type === 'asset');
    if (!field) return unavailable();
    const png = await d.preview(link, user, session, field.value);
    if (!png) return unavailable();
    h.res.writeHead(200, { ...d.headers, 'content-type': 'image/png' }); h.res.end(png);
  });
  route('POST', guestRoute, async h => {
    const { user, session, scope, link, name } = await guest(h);
    const type = h.req.headers['content-type'] || '';
    if (!type.startsWith('multipart/form-data;')) throw new FieldRequestError(400, 'Use the field form to send your changes.');
    const buf = await readRaw(h.req, maxBytes);
    let form: FormData;
    try { form = await new Response(new Uint8Array(buf), { headers: { 'content-type': type } }).formData(); }
    catch { throw new FieldRequestError(400, 'The form could not be read.'); }
    const token = form.get('response');
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(token)) throw new FieldRequestError(400, 'Open the form again before sending.');
    const id = sha256Hex(link.id + '/' + token);
    const fields = await requestFields(session.inputs, scope).catch(() => []);
    let submittedIds: string[] = [];
    let reply = await d.store.getDesignFieldReply(id);
    if (!reply) {
      const { changes, before } = await fieldPatch(form, session, scope);
      submittedIds = Object.keys(changes);
      reply = { id, sessionId: session.id, linkId: link.id, state: 'pending', createdAt: new Date().toISOString(), payload: { name, scope, changes, before } };
      await guest(h);
      const created = await d.store.putDesignFieldReply(reply);
      if (created === 'full') throw new FieldRequestError(409, 'The designer needs to review the waiting responses first.');
      if (created === 'exists') reply = await d.store.getDesignFieldReply(id);
    }
    if (!reply || reply.linkId !== link.id) return unavailable();
    if (!submittedIds.length) submittedIds = Object.keys(reply.payload.changes);
    if (scope.mode === 'live') {
      const current = await guest(h);
      try { await apply(current.user, current.session, reply, guestActor(link.id)); }
      catch (error) {
        if (error instanceof FieldRequestError) await d.store.declineDesignFieldReply(session.id, reply.id, new Date().toISOString());
        throw error;
      }
    }
    const itemTitle = requestTitle(session);
    const reviewerName = !user.disabledAt ? nameWithoutEmail(user) : 'the designer';
    const fieldLabels = submittedIds.map(fid => fields.find(f => f.id === fid)?.input.label || fid);
    const statusLine = scope.mode === 'review'
      ? `Sent to ${esc(reviewerName)} for review. The master document has not changed yet.`
      : `Applied directly to ${esc(itemTitle)}. Your changes are saved in the shared document.`;
    const receiptBody = `<div class="card">`
      + `<p><strong>${statusLine}</strong></p>`
      + `<p class="muted">Item: ${esc(itemTitle)}</p>`
      + (fieldLabels.length ? `<p class="muted">Submitted fields: ${esc(fieldLabels.join(', '))}</p>` : '')
      + `<p class="muted">Receipt <span class="tag">${esc(reply.id.slice(0, 8))}</span> · ${esc(utcMoment(reply.createdAt, Date.now()))}</p>`
      + actionLink(fieldGuestPath(link.id), 'Make another update')
      + `</div>`;
    page(h.res, 200, serverPage(d.workspace, receiptBody, itemTitle));
  });
  route('GET', '/api/v1/sessions/:session/field-options', async h => {
    const { user, session } = await employee(h);
    if (!await d.canMint(user, session)) return unavailable();
    const fields = await editableRequestFields(session.inputs);
    sendJson(h.res, 200, { rev: session.rev, fields: fields.map(f => ({ id: f.id, label: f.input.label || f.id })), reviewPath: fieldReviewPath(session.id) }, { 'cache-control': 'private, no-store' });
  });
  route('GET', reviewRoute, async h => {
    const { session } = await employee(h);
    const replies = (await d.store.listDesignFieldReplies(session.id)).filter(r => r.payload.scope.mode === 'review');
    page(h.res, 200, await replyPage(d.workspace, session, replies, fieldReviewPath(session.id)));
  });
  route('GET', reviewRoute + '/:reply/current/:field', async h => {
    const { session, user } = await employee(h);
    const reply = await d.store.getDesignFieldReply(h.params.reply!);
    if (reply?.sessionId !== session.id || reply.state !== 'pending' || !Object.hasOwn(reply.payload.changes, h.params.field!)) return unavailable();
    const field = (await requestFields(session.inputs, reply.payload.scope)).find(f => f.id === h.params.field && f.input.type === 'asset');
    const link = await d.store.getLink(reply.linkId);
    if (!field || !link) return unavailable();
    const image = await d.preview(link, user, session, field.value);
    if (!image) return unavailable();
    h.res.writeHead(200, { ...d.headers, 'content-type': 'image/png' }); h.res.end(image);
  });
  route('GET', reviewRoute + '/:reply/image/:field', async h => {
    const { session } = await employee(h);
    const reply = await d.store.getDesignFieldReply(h.params.reply!);
    if (reply?.sessionId !== session.id || reply.state !== 'pending') return unavailable();
    const value = reply.payload.changes[h.params.field!] as { url?: unknown } | undefined;
    const m = typeof value?.url === 'string' && /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(value.url);
    if (!m) return unavailable();
    h.res.writeHead(200, { ...d.headers, 'content-type': 'image/' + m[1] }); h.res.end(Buffer.from(m[2]!, 'base64'));
  });
  route('POST', reviewRoute + '/:reply', async h => {
    const { user, session } = await employee(h);
    const reply = await d.store.getDesignFieldReply(h.params.reply!);
    if (reply?.sessionId !== session.id || reply.payload.scope.mode !== 'review') return unavailable();
    const decision = new URLSearchParams((await readRaw(h.req, 1024)).toString()).get('decision');
    if (decision === 'accept') await apply(user, session, reply, 'user:' + user.id);
    else if (decision === 'decline') {
      if (reply.state !== 'declined' && !await d.store.declineDesignFieldReply(session.id, reply.id, new Date().toISOString())) throw new FieldRequestError(409, 'The response has already been decided.');
    } else throw new FieldRequestError(400, 'Choose whether to accept or decline.');
    h.res.writeHead(303, { ...d.headers, location: fieldReviewPath(session.id) }); h.res.end();
  });
}

async function fieldPatch(form: FormData, session: SessionRecord, scope: FieldRequest) {
  const fields = await requestFields(session.inputs, scope);
  const draft = (await fieldEngine()).designSessionDraft(session.inputs)!;
  const values: Record<string, unknown> = Object.create(null);
  const seen: Record<string, unknown> = Object.create(null);
  for (const field of fields) {
    seen[field.id] = form.get('seen-' + field.id);
    const value = form.get('field-' + field.id);
    if (field.input.type === 'asset') {
      if (value && typeof value !== 'string' && value.size) values[field.id] = await fieldImage(value, draft.inputs.find(f => f.input.id === field.id)?.image);
    } else if (typeof value === 'string') values[field.id] = value;
  }
  return prepareFieldChanges(session.inputs, scope, values, seen);
}
