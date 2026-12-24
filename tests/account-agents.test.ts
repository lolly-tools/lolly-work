// SPDX-License-Identifier: MPL-2.0
/**
 * Account agent invitations: an agent acts for one person across the instance,
 * with that person's current permissions, and never past the routes kept from agents.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../server/src/api/app.ts';
import { parseConfig } from '../server/src/config/instance.ts';
import { createMemoryStore } from '../server/src/store/memory.ts';
import { createMemoryBlobStore } from '../server/src/blobs/memory.ts';
import { mintSessionCookie } from '../server/src/iam/sessions.ts';
import type { Store, UserRecord } from '../server/src/store/types.ts';
import { ACCOUNT_TOOLS, classifyAccountRoute, matchAccountRoute, withholdBlock, withholdCredentials, WITHHELD } from '../server/src/agents/account.ts';
import { withFreshPostgres } from './pg-test-schema.ts';

type Invitation = { secret: string; endpoint: string; agent: { id: string } };
type Result = { isError?: boolean; tools?: { name: string }[]; structuredContent?: Record<string, unknown>; content?: { text: string }[] };
type Refusal = { code: string; message: string; status?: number };

test('routes kept from an agent, and the routes behind each switch', () => {
  const cls = classifyAccountRoute;
  for (const [method, path] of [
    ['POST', '/api/auth/login'], ['GET', '/scim/v2/Users'], ['POST', '/api/workspace/mcp'], ['POST', '/api/v1/mcp'],
    ['POST', '/api/v1/tokens'], ['DELETE', '/api/v1/tokens/:id'], ['PUT', '/api/v1/tokens/:id/limits'], ['POST', '/api/v1/scim/tokens'],
    ['POST', '/api/v1/me/agents'], ['DELETE', '/api/v1/me/agents/:agentId'], ['POST', '/api/v1/projects/:id/agents'], ['DELETE', '/api/v1/sessions/:id/agents/:agentId'],
    ['POST', '/api/v1/me/revoke-sessions'], ['GET', '/api/v1/me/sessions'], ['POST', '/api/v1/me/sessions/:id/end'],
    ['GET', '/api/v1/users/:id/sessions'], ['POST', '/api/v1/users/:id/sessions/:sessionId/end'], ['DELETE', '/api/v1/me/identities/:idp/:subjectHash'], ['DELETE', '/api/v1/users/:id/identities/:idp/:subjectHash'],
    ['POST', '/api/v1/users/:id/password/unlock'], ['POST', '/api/v1/admin/password-links'], ['POST', '/api/v1/auth/device'], ['GET', '/api/v1/auth/device/pending'],
    ['POST', '/api/v1/system/setup/configuration'],
    // A credential under any resource, not only the instance's own token routes.
    ['POST', '/api/v1/programmes/:id/tokens'], ['PUT', '/api/v1/programmes/:id/tokens/:tokenId'], ['DELETE', '/api/v1/programmes/:id/tokens/:tokenId'],
    ['PUT', '/api/v1/catalog/providers/:id/credential'], ['DELETE', '/api/v1/edge/providers/:id/credential'], ['PUT', '/api/v1/tokens/:id/programme'],
    ['POST', '/api/v1/users/:id/revoke-sessions'], ['POST', '/api/v1/programmes/:id/view-as'], ['POST', '/api/v1/view-as/end'], ['GET', '/api/v1/config/export'],
    ['POST', '/api/v1/some/future/resource/:id/tokens'],
  ] as const) assert.equal(cls(method, path), 'never', `${method} ${path}`);
  assert.equal(cls('POST', '/api/v1/catalog/submissions/:id/act'), 'approve', 'a decision under any resource');
  assert.equal(cls('POST', '/api/v1/access-requests/:id/decline'), 'approve');
  for (const [method, path] of [['POST', '/api/v1/programmes/:id/people'], ['PUT', '/api/v1/projects/:id/sharing'], ['PUT', '/api/v1/projects/:id/members/:userId/expiry'],
    ['GET', '/api/v1/projects/:id/invite-links'], ['GET', '/api/v1/links'], ['POST', '/api/v1/links/:id/revoke'], ['POST', '/api/v1/invitations/:id/link']] as const) {
    assert.equal(cls(method, path), 'invite', `${method} ${path}`);
  }
  assert.equal(cls('POST', '/api/v1/approvals/:id/act'), 'approve');
  assert.equal(cls('POST', '/api/v1/access-requests/:id/approve'), 'approve');
  assert.equal(cls('POST', '/api/v1/approvals'), 'open', 'asking for an approval is not deciding one');
  for (const path of ['/api/v1/destinations/:id/deliveries', '/api/v1/renders/:id/deliveries', '/api/v1/jobs/:id/deliveries', '/api/v1/deliveries/:id/retry']) assert.equal(cls('POST', path), 'deliver', path);
  for (const [method, path] of [['POST', '/api/v1/invitations'], ['POST', '/api/v1/projects/:id/invite'], ['POST', '/api/v1/projects/:id/invite-links'],
    ['PATCH', '/api/v1/projects/:id/members/:userId'], ['POST', '/api/v1/links'], ['POST', '/api/v1/collab/invites']] as const) assert.equal(cls(method, path), 'invite', path);
  for (const [method, path] of [['GET', '/api/v1/approvals/:id'], ['GET', '/api/v1/deliveries'], ['GET', '/api/v1/projects/:id/members'], ['GET', '/api/v1/tokens'],
    ['GET', '/api/v1/me/agents'], ['POST', '/api/v1/projects'], ['POST', '/api/v1/grants'], ['PUT', '/api/v1/users/:id/local-groups'], ['POST', '/api/v1/render'],
    ['GET', '/api/v1/agents/activity']] as const) assert.equal(cls(method, path), 'open', `${method} ${path}`);

  // A bearer that would outlive the invitation never reaches the agent.
  assert.deepEqual(withholdCredentials({ jobId: 'j1', resultToken: 'lwj_abc', nested: [{ secret: 's', name: 'kept' }], tokens: [{ id: 't1', label: 'Script' }],
    resultUrl: '/api/v1/jobs/j1/result?token=lwj_abc&page=2', download: 'https://files.example/x?X-Amz-Signature=abc&ok=1', plain: 'a?b',
    link: '/l/invite/eyJhbGciOi.signed', guest: 'https://work.example/l/abc?s=SIGNED&v=1', note: `key lwa_${'a'.repeat(43)} pasted here`,
    escaped: '/l/abc?%73=SIGNED', long: `${'x'.repeat(5000)} /l/abc?s=SIGNED` }),
  { jobId: 'j1', resultToken: WITHHELD, nested: [{ secret: WITHHELD, name: 'kept' }], tokens: [{ id: 't1', label: 'Script' }],
    resultUrl: '/api/v1/jobs/j1/result?token=withheld&page=2', download: 'https://files.example/x?X-Amz-Signature=withheld&ok=1', plain: 'a?b',
    link: WITHHELD, guest: 'https://work.example/l/abc?s=withheld&v=1', note: WITHHELD,
    escaped: '/l/abc?%73=withheld', long: `${'x'.repeat(5000)} /l/abc?s=withheld` });

  // A file handed over inline is checked too: its text is redacted, and a file that holds a bearer stays behind.
  const key = `lwa_${'b'.repeat(43)}`;
  assert.deepEqual(withholdBlock({ type: 'image', data: Buffer.from('plain pixels').toString('base64'), mimeType: 'image/png' }), { type: 'image', data: Buffer.from('plain pixels').toString('base64'), mimeType: 'image/png' });
  assert.equal(withholdBlock({ type: 'image', data: Buffer.from(`tEXt ${key}`).toString('base64'), mimeType: 'image/png' }).type, 'text');
  assert.equal(JSON.stringify(withholdBlock({ type: 'resource', resource: { uri: 'u', mimeType: 'image/svg+xml', text: `<svg><text>${key}</text></svg>` } })).includes(key), false);
  assert.equal(JSON.stringify(withholdBlock({ type: 'resource', resource: { uri: 'u', mimeType: 'application/pdf', blob: Buffer.from(`/l/invite/abc.def`).toString('base64') } })).includes('blob'), false);

  // The tool list is closed: every tool is bound to one route, none to a route kept from agents,
  // and only delivery sits behind a switch.
  assert.equal(new Set(ACCOUNT_TOOLS.map(tool => tool.name)).size, ACCOUNT_TOOLS.length);
  for (const tool of ACCOUNT_TOOLS) {
    assert.notEqual(cls(tool.route.method, tool.route.path), 'never', tool.name);
    assert.equal('path' in tool.inputSchema.properties || 'method' in tool.inputSchema.properties || 'url' in tool.inputSchema.properties, false, `${tool.name} takes no address`);
  }
  assert.deepEqual(ACCOUNT_TOOLS.filter(tool => cls(tool.route.method, tool.route.path) !== 'open').map(tool => tool.name), ['deliver_render']);

  const routes = [{ method: 'GET', path: '/api/v1/users/:id', delivery: 'person-private' as const, declared: false },
    { method: 'DELETE', path: '/api/v1/scim/tokens/*', delivery: 'person-private' as const, declared: false }];
  assert.equal(matchAccountRoute(routes, 'GET', '/api/v1/users/usr_1')?.path, '/api/v1/users/:id');
  assert.equal(matchAccountRoute(routes, 'GET', '/api/v1/users/usr_1/extra'), null);
  assert.equal(matchAccountRoute(routes, 'POST', '/api/v1/users/usr_1'), null);
  assert.equal(matchAccountRoute(routes, 'DELETE', '/api/v1/scim/tokens/a/b')?.path, '/api/v1/scim/tokens/*');
});

async function exercise(store: Store) {
  const pack = await mkdtemp(join(tmpdir(), 'lw-account-agents-'));
  await mkdir(join(pack, 'catalog/tools'), { recursive: true });
  await writeFile(join(pack, 'catalog/tools/index.json'), JSON.stringify({ version: 1, tools: [] }));
  const member = await store.upsertUserBySub({ sub: 'member', email: 'member@example.invalid', groups: [], role: 'member' });
  const other = await store.upsertUserBySub({ sub: 'other', email: 'other@example.invalid', groups: [], role: 'member' });
  const admin = await store.upsertUserBySub({ sub: 'admin', email: 'admin@example.invalid', groups: ['admin'], role: 'admin' });
  const now = new Date().toISOString();
  await store.putProject({ id: 'mine', name: 'Mine', ownerId: member.id, visibility: 'private', createdAt: now });
  await store.putProject({ id: 'theirs', name: 'Theirs', ownerId: other.id, visibility: 'private', createdAt: now });
  await store.putSession({ id: 'mysession', projectId: 'mine', toolId: 'design', toolVersion: '1', inputs: { title: 'Launch poster' }, meta: {}, createdBy: member.id, updatedBy: member.id, rev: 1, updatedAt: now });
  await store.putSession({ id: 'outside', projectId: 'theirs', toolId: 'design', toolVersion: '1', inputs: { title: 'Private' }, meta: {}, createdBy: other.id, updatedBy: other.id, rev: 1, updatedAt: now });
  let app: ReturnType<typeof buildApp>;
  const server = createServer((req, res) => void app(req, res));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert.ok(address && typeof address === 'object'); const base = `http://127.0.0.1:${address.port}`;
  const config = parseConfig(JSON.stringify({ instance: { name: 'Accounts', baseUrl: base, pack }, rateLimit: { enabled: false }, idp: { additional: [{ id: 'email', kind: 'password' }] } }));
  app = buildApp({ config, store, blobs: createMemoryBlobStore(), secrets: { session: 'test-session', link: 'test-link' } });
  const cookie = (user: UserRecord) => mintSessionCookie({ sub: user.sub, email: user.email, name: user.sub, groups: user.groups, role: user.role, epoch: user.sessionEpoch }, 'test-session', false).split(';')[0]!;
  const http = (user: UserRecord, method: string, path: string, body?: unknown) => fetch(base + path, { method, headers: { cookie: cookie(user), connection: 'close', ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const invite = async (user: UserRecord, role = 'editor') => {
    const response = await http(user, 'POST', '/api/v1/me/agents', { label: `${user.sub} helper`, role, hours: 24 });
    assert.equal(response.status, 201); return await response.json() as Invitation;
  };
  const rpc = async (invitation: Invitation, method: string, params?: unknown, origin = base) => {
    // The agent's own rate limit (24 calls, refilled at 4 a second) is real here, so a refused call waits and asks again.
    for (let attempt = 0; ; attempt++) {
      const response = await fetch(base + '/api/workspace/mcp', { method: 'POST', headers: { authorization: `Bearer ${invitation.secret}`, origin, 'content-type': 'application/json', connection: 'close' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }) });
      if (response.status !== 429 || attempt === 8) return { status: response.status, body: await response.json() as { result?: Result; error?: { code: number | string; message: string } } };
      await response.arrayBuffer(); await new Promise(resolve => setTimeout(resolve, 400));
    }
  };
  const call = async (invitation: Invitation, name: string, args: Record<string, unknown> = {}) => (await rpc(invitation, 'tools/call', { name, arguments: args })).body;
  const value = async (invitation: Invitation, name: string, args: Record<string, unknown> = {}) => {
    const { result } = await call(invitation, name, args);
    assert.ok(result); assert.equal(result.isError, undefined, result.content?.at(-1)?.text ?? `${name} failed`);
    return result.structuredContent!;
  };
  const refused = async (invitation: Invitation, name: string, args: Record<string, unknown> = {}): Promise<Refusal> => {
    const { result } = await call(invitation, name, args);
    assert.equal(result?.isError, true, `${name} should be refused`);
    return JSON.parse(result!.content!.at(-1)!.text) as Refusal;
  };
  const toolsOf = async (invitation: Invitation) => (await rpc(invitation, 'tools/list')).body.result!.tools!.map(tool => tool.name);
  try {
    const a = await invite(member), readOnly = await invite(member, 'viewer'), boss = await invite(admin);

    // The person's own list never shows a secret, and a credential is not a REST login.
    const listingText = await (await http(member, 'GET', '/api/v1/me/agents')).text();
    assert.equal(listingText.includes(a.secret), false); assert.equal(listingText.includes('tokenHash'), false);
    const listing = JSON.parse(listingText) as { enabled: boolean; mayAct: Record<string, boolean>; agents: { id: string }[] };
    assert.equal(listing.enabled, true); assert.deepEqual(listing.mayAct, { approve: false, deliver: false, invite: false });
    assert.deepEqual(listing.agents.map(row => row.id).sort(), [a.agent.id, readOnly.agent.id].sort());
    assert.equal((await fetch(base + '/api/v1/projects', { headers: { authorization: `Bearer ${a.secret}` } })).status, 401, 'an account credential does not grant REST access');
    assert.equal((await rpc(a, 'ping', {}, 'https://elsewhere.invalid')).status, 403);
    assert.equal((await fetch(base + '/api/v1/me/agents', { method: 'POST', headers: { authorization: `Bearer ${a.secret}`, 'content-type': 'application/json' }, body: JSON.stringify({ label: 'x', role: 'editor', hours: 1 }) })).status, 401, 'an agent cannot mint an agent');

    // A fixed list of tools. None takes an address; delivery waits for its switch; a viewer only reads.
    const tools = await toolsOf(a);
    for (const name of ['read_profile', 'list_projects', 'list_project_sessions', 'read_session', 'list_tools', 'describe_tool', 'validate', 'search_assets']) assert.ok(tools.includes(name), name);
    for (const name of ['call_api', 'list_api', 'deliver_render', 'request_approval', 'get_approval', 'withdraw_approval']) assert.equal(tools.includes(name), false, name);
    const viewerTools = await toolsOf(readOnly);
    assert.ok(viewerTools.includes('list_projects')); assert.ok(viewerTools.includes('validate'), 'a check that changes nothing is a read');
    assert.deepEqual(await toolsOf(boss), tools, 'an administrator’s agent is offered the same reviewed tools');

    const profile = await value(a, 'read_profile'); assert.ok(Object.keys(profile).length > 0);

    // Each tool answers as the person: their projects and sessions, and no one else's.
    const names = JSON.stringify(await value(a, 'list_projects')); assert.ok(names.includes('Mine')); assert.equal(names.includes('Theirs'), false);
    assert.ok(JSON.stringify(await value(a, 'list_project_sessions', { projectId: 'mine' })).includes('mysession'));
    assert.ok(JSON.stringify(await value(readOnly, 'read_session', { sessionId: 'mysession' })).includes('Launch poster'));
    assert.equal((await refused(a, 'list_project_sessions', { projectId: 'theirs' })).status, (await http(member, 'GET', '/api/v1/projects/theirs/sessions')).status, 'another person’s project answers the agent as it answers the person');
    assert.equal((await refused(a, 'read_session', { sessionId: 'outside' })).status, (await http(member, 'GET', '/api/v1/sessions/outside')).status);
    assert.equal(JSON.stringify(await call(a, 'read_session', { sessionId: 'outside' })).includes('Private'), false);

    // Arguments are checked against the tool's own schema, and nothing outside the list exists.
    assert.equal((await refused(a, 'read_session', { sessionId: '../../tokens' })).code, 'INVALID_INPUT');
    assert.equal((await refused(a, 'list_projects', { path: '/api/v1/tokens' })).code, 'INVALID_INPUT');
    assert.equal((await call(a, 'call_api', { method: 'POST', path: '/api/v1/tokens' })).error?.message, 'Unknown tool');

    // A viewer invitation does not write, and delivery waits for an administrator.
    assert.equal((await refused(readOnly, 'render_tool', { toolId: 'design' })).code, 'READ_ONLY');
    assert.match((await refused(a, 'deliver_render', { renderId: 'r1', destinationId: 'd1' })).message, /administrator has not allowed/);

    // The audit trail names the agent, the person and the tool, and holds no argument.
    const trail = (await store.listAudit()).filter(event => event.action === 'agent.tool-call' && event.actor === `agent:${a.agent.id}`);
    assert.ok(trail.some(event => event.subject === `user:${member.id}` && event.payload?.tool === 'list_project_sessions' && event.payload?.outcome === 'succeeded'
      && event.payload?.invitedBy === `user:${member.id}` && event.payload?.scope === 'account'));
    assert.ok(trail.some(event => event.payload?.tool === 'unknown' && event.payload?.outcome === 'rejected'));
    assert.equal(JSON.stringify(trail).includes('mysession'), false); assert.equal(JSON.stringify(trail).includes('/api/v1/tokens'), false);
    assert.equal((await store.listAccountAgents(member.id)).length, 2, 'no invitation was minted by an agent');

    // Revoking, turning invitations off, and a disabled inviter.
    assert.equal((await http(other, 'DELETE', `/api/v1/me/agents/${a.agent.id}`)).status, 404, 'only the inviter revokes');
    assert.equal((await http(member, 'DELETE', `/api/v1/me/agents/${readOnly.agent.id}`)).status, 204);
    assert.equal((await rpc(readOnly, 'ping')).status, 401);
    await store.putFlagGovernance({ id: 'agents-account', default: 'off', updatedAt: now });
    const stopped = await http(member, 'POST', '/api/v1/me/agents', { label: 'Later', role: 'viewer', hours: 1 });
    assert.equal(stopped.status, 403); assert.equal(((await stopped.json()) as { error: { code: string } }).error.code, 'AGENT_INVITES_OFF');
    assert.equal((await rpc(a, 'ping')).status, 200, 'an invitation already made keeps working');
    await store.setUserDisabled(member.id, new Date().toISOString());
    assert.equal((await rpc(a, 'ping')).status, 401);
    assert.equal((await rpc(boss, 'ping')).status, 200);
  } finally {
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(pack, { recursive: true, force: true });
  }
}

test('an account agent acts with its inviter’s permissions and never past them (memory)', () => exercise(Object.assign(createMemoryStore(), { storageKind: 'postgres' as const })));
test('an account agent acts with its inviter’s permissions and never past them (Postgres)', { skip: !process.env.LW_TEST_DATABASE_URL }, () => withFreshPostgres(process.env.LW_TEST_DATABASE_URL!, exercise));
