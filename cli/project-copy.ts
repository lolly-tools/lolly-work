// SPDX-License-Identifier: MPL-2.0
/**
 * `lw projects export` and `lw projects import`: carry one project from an instance to
 * another as a folder on the person's own disk.
 *
 *   <folder>/project.json      the project, its folders, sessions and file records
 *   <folder>/files/<sha256>    each file's bytes, named by what they are
 *   <folder>/import-*.json     what one import has made so far, so it can go on
 *
 * Both ends use the ordinary API as the person who runs them, so nobody reads or creates
 * anything here that they could not in the app. Nothing at the source changes. The copy
 * is a new private project owned by whoever imports it. People, roles, links, comments,
 * approvals and saved versions stay behind, because they belong to the instance.
 */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileSource, resumableUpload } from './upload-client.ts';

export const PROJECT_COPY_SCHEMA = 'lolly-project-copy-v1';
const LEFT_BEHIND = ['people and roles', 'sharing links', 'comments', 'approvals', 'saved versions and history'];

export interface CopiedSession { id: string; toolId: string; toolVersion: string; inputs: Record<string, unknown>; meta: Record<string, unknown>; rev: number }
export interface CopiedFile { id: string; name: string; size: number; checksum: string; contentType: string; asset: Record<string, unknown> }
export interface CopiedFolder { id: string; parentId: string | null; name: string; items: Array<{ kind: 'session' | 'file'; ref: string }> }
export interface ProjectCopy {
  schema: typeof PROJECT_COPY_SCHEMA; exportedAt: string; source: { base: string; projectId: string }; name: string;
  folders: CopiedFolder[]; sessions: CopiedSession[]; files: CopiedFile[]; notIncluded: string[];
}

export interface CopyDeps {
  base: string;
  request(path: string, init?: { method?: string; body?: unknown }): Promise<Response>;
  /** Sent with each uploaded part. */
  headers: Record<string, string>;
  say(line: string): void;
  fetch?: typeof fetch;
}
export class ProjectCopyError extends Error {}

const ID = /^[A-Za-z0-9_-]{1,128}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const project = (id: string, tail = ''): string => `/api/v1/projects/${encodeURIComponent(id)}${tail}`;
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

async function json<T>(deps: CopyDeps, path: string, init?: { method?: string; body?: unknown }): Promise<T> {
  const res = await deps.request(path, init);
  if (!res.ok) {
    const error = (await res.json().catch(() => null) as { error?: { code?: string; message?: string } } | null)?.error;
    throw new ProjectCopyError(`${init?.method ?? 'GET'} ${path.split('?')[0]} was refused (${res.status} ${error?.code ?? ''}): ${error?.message ?? 'no reason given'}`);
  }
  return await res.json() as T;
}

async function digestOf(path: string): Promise<string | null> {
  try {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
    return hash.digest('hex');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Replace a private file in one step, so an interruption never leaves half of one. */
async function save(path: string, value: unknown): Promise<void> {
  await writeFile(`${path}.part`, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await rename(`${path}.part`, path);
}

/** Read one project into `dir`. Run again on the same folder, it fetches only what changed. */
export async function exportProject(deps: CopyDeps, id: string, dir: string): Promise<ProjectCopy> {
  const files = join(dir, 'files'), at = join(dir, 'project.json');
  const earlier = await readFile(at, 'utf8').then((text) => readCopy(text), (error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error; });
  if (earlier && (earlier.source.projectId !== id || earlier.source.base !== deps.base)) throw new ProjectCopyError(`${dir} already holds a copy of another project. Choose a new folder.`);
  await mkdir(files, { recursive: true, mode: 0o700 });

  type SessionRow = { id: string; rev: number };
  const kept = new Map<string, CopiedSession>((earlier?.sessions ?? []).map((s) => [s.id, s]));
  let name = '', rows: SessionRow[] = [], records: CopiedFile[] = [], folders: CopiedFolder[] = [];
  // People may be working in it. Read until one pass finds nothing newer than what is kept.
  for (let pass = 1; ; pass++) {
    const list = await json<{ project: { name: string }; sessions: SessionRow[] }>(deps, project(id, '/sessions'));
    name = list.project.name; rows = list.sessions;
    records = (await json<{ files: CopiedFile[] }>(deps, project(id, '/files'))).files;
    folders = (await json<{ folders: CopiedFolder[] }>(deps, project(id, '/folders'))).folders;
    let changed = 0;
    for (const row of rows) {
      if (kept.get(row.id)?.rev === row.rev) continue;
      const s = await json<CopiedSession>(deps, `/api/v1/sessions/${encodeURIComponent(row.id)}`);
      kept.set(row.id, { id: s.id, toolId: s.toolId, toolVersion: s.toolVersion, inputs: s.inputs, meta: s.meta, rev: s.rev });
      changed++;
    }
    for (const file of records) {
      if (!DIGEST.test(file.checksum)) throw new ProjectCopyError(`${file.name} has no usable checksum`);
      const path = join(files, file.checksum);
      if ((await stat(path).catch(() => null))?.size === file.size && await digestOf(path) === file.checksum) continue;
      deps.say(`file ${file.name} (${file.size} bytes)`);
      const res = await deps.request(project(id, `/files/${encodeURIComponent(file.id)}`));
      if (!res.ok || !res.body) throw new ProjectCopyError(`${file.name} could not be read (${res.status})`);
      const hash = createHash('sha256'), handle = await open(`${path}.part`, 'w', 0o600);
      try { for await (const chunk of res.body) { hash.update(chunk); await handle.writeFile(chunk); } } finally { await handle.close(); }
      if (hash.digest('hex') !== file.checksum) { await rm(`${path}.part`, { force: true }); throw new ProjectCopyError(`${file.name} did not arrive whole. Run the same command again.`); }
      await rename(`${path}.part`, path);
      changed++;
    }
    if (!changed) break;
    if (pass === 5) throw new ProjectCopyError('The project kept changing while it was read. Ask people to pause, then run the same command again.');
  }

  const sessionIds = new Set(rows.map((s) => s.id)), fileIds = new Set(records.map((f) => f.id));
  const copy: ProjectCopy = {
    schema: PROJECT_COPY_SCHEMA, exportedAt: new Date().toISOString(), source: { base: deps.base, projectId: id }, name,
    folders: folders.map((f) => ({ id: f.id, parentId: f.parentId ?? null, name: f.name, items: f.items.filter((i) => (i.kind === 'session' ? sessionIds : fileIds).has(i.ref)).map((i) => ({ kind: i.kind, ref: i.ref })) })),
    sessions: rows.map((s) => kept.get(s.id)!),
    files: records.map((f) => ({ id: f.id, name: f.name, size: f.size, checksum: f.checksum, contentType: f.contentType, asset: f.asset ?? {} })),
    notIncluded: LEFT_BEHIND,
  };
  await save(at, copy);
  return copy;
}

/** A copy is a file from somewhere else, so everything it says is checked before use. */
export function readCopy(text: string): ProjectCopy {
  const bad = (what: string): never => { throw new ProjectCopyError(`This is not a project copy this version can read: ${what}`); };
  let v: ProjectCopy;
  try { v = JSON.parse(text) as ProjectCopy; } catch { return bad('it is not JSON'); }
  if (!isObject(v) || v.schema !== PROJECT_COPY_SCHEMA) return bad(`it does not say ${PROJECT_COPY_SCHEMA}`);
  if (typeof v.name !== 'string' || !isObject(v.source) || typeof v.source.base !== 'string' || !ID.test(String(v.source.projectId))) return bad('its name or source');
  const lists = [v.folders, v.sessions, v.files];
  if (!lists.every(Array.isArray) || !lists.flat().every((row) => isObject(row) && ID.test(String(row.id)))) return bad('its lists');
  if (new Set(lists.flat().map((row) => row.id)).size !== lists.flat().length) return bad('two records share an id');
  if (!v.sessions.every((s) => typeof s.toolId === 'string' && isObject(s.inputs) && isObject(s.meta))) return bad('a session');
  if (!v.files.every((f) => typeof f.name === 'string' && typeof f.contentType === 'string' && DIGEST.test(String(f.checksum)) && Number.isSafeInteger(f.size) && f.size > 0)) return bad('a file');
  if (!v.folders.every((f) => typeof f.name === 'string' && (f.parentId === null || ID.test(String(f.parentId))) && Array.isArray(f.items) && f.items.every((i) => (i.kind === 'session' || i.kind === 'file') && ID.test(String(i.ref))))) return bad('a folder');
  return v;
}

/** Parents before children. A folder whose parent is missing or in a loop goes to the top. */
export function folderOrder(folders: readonly CopiedFolder[]): CopiedFolder[] {
  const left = new Map(folders.map((f) => [f.id, f])), out: CopiedFolder[] = [];
  while (left.size) {
    const ready = [...left.values()].filter((f) => !f.parentId || !left.has(f.parentId));
    for (const f of ready.length ? ready : [[...left.values()][0]!]) {
      out.push(f.parentId && out.some((o) => o.id === f.parentId) ? f : { ...f, parentId: null });
      left.delete(f.id);
    }
  }
  return out;
}

/** The same document, naming the new project, files and sessions wherever it named the old. */
export function repoint<T>(value: T, ids: Readonly<Record<string, string>>, from: string, to: string): T {
  let text = JSON.stringify(value);
  const part = (address: string) => JSON.stringify(`${address.replace(/\/+$/, '')}/api/v1/projects/`).slice(1, -1);
  text = text.replaceAll(part(from), part(to));
  const known = Object.keys(ids);
  if (known.length) text = text.replace(new RegExp(known.sort((a, b) => b.length - a.length).join('|'), 'g'), (id) => ids[id]!);
  return JSON.parse(text) as T;
}

interface ImportState { base: string; exportedAt: string; ids: Record<string, string>; placed: string[]; linked: string[]; done?: true }
export interface ImportResult { projectId: string; folders: number; sessions: number; files: number; missingTools: string[]; resumed: boolean }

/** Make the project in `dir` on this instance. Run again after a stop, it goes on where it was. */
export async function importProject(deps: CopyDeps, dir: string, options: { name?: string } = {}): Promise<ImportResult> {
  const copy = readCopy(await readFile(join(dir, 'project.json'), 'utf8').catch(() => { throw new ProjectCopyError(`${dir} holds no project.json. Give the folder lw projects export made.`); }));
  // Every byte is checked before anything is made.
  for (const file of copy.files) if (await digestOf(join(dir, 'files', file.checksum)) !== file.checksum) throw new ProjectCopyError(`${file.name} is missing from the copy or was changed. Export it again.`);

  const statePath = join(dir, `import-${createHash('sha256').update(deps.base).digest('hex').slice(0, 12)}.json`);
  const saved = await readFile(statePath, 'utf8').then((text) => JSON.parse(text) as ImportState, () => null);
  if (saved?.done) throw new ProjectCopyError(`This copy is already on ${deps.base} as project ${saved.ids[copy.source.projectId]}. Delete ${statePath} to make another.`);
  if (saved && saved.exportedAt !== copy.exportedAt) throw new ProjectCopyError(`An unfinished import of an earlier export is here. Delete ${statePath} to begin again.`);
  const state: ImportState = saved ?? { base: deps.base, exportedAt: copy.exportedAt, ids: {}, placed: [], linked: [] };
  const made = async (from: string, to: string) => { state.ids[from] = to; await save(statePath, state); };
  const { ids } = state;

  const index = await deps.request('/catalog/tools/index.json').then((res) => res.ok ? res.json() as Promise<{ tools?: Array<{ id?: string }> }> : null).catch(() => null);
  const here = Array.isArray(index?.tools) ? new Set(index.tools.map((t) => t.id)) : null;
  const missingTools = here ? [...new Set(copy.sessions.map((s) => s.toolId))].filter((t) => !here.has(t)).sort() : [];

  const old = copy.source.projectId;
  if (!ids[old]) await made(old, (await json<{ id: string }>(deps, '/api/v1/projects', { method: 'POST', body: { name: options.name ?? copy.name, visibility: 'private' } })).id);
  const target = ids[old]!;
  for (const folder of folderOrder(copy.folders)) {
    if (!ids[folder.id]) await made(folder.id, (await json<{ folder: { id: string } }>(deps, project(target, '/folders'), { method: 'POST', body: { name: folder.name, parentId: folder.parentId ? ids[folder.parentId] : null } })).folder.id);
  }
  for (const file of copy.files) {
    if (ids[file.id]) continue;
    deps.say(`file ${file.name} (${file.size} bytes)`);
    const source = await fileSource(join(dir, 'files', file.checksum));
    try {
      const done = await resumableUpload({ base: deps.base, headers: deps.headers, target: { kind: 'project', projectId: target }, source, name: file.name, contentType: file.contentType, asset: file.asset,
        // Two files can hold the same bytes, so an unfinished upload is not carried between them.
        state: { get: async () => null, set: async () => {}, delete: async () => {} }, ...(deps.fetch ? { fetch: deps.fetch } : {}) });
      await made(file.id, done.id);
    } finally { await source.close(); }
  }
  const body = (s: CopiedSession) => ({ inputs: repoint(s.inputs, ids, copy.source.base, deps.base), meta: repoint(s.meta, ids, copy.source.base, deps.base) });
  const sessionIds = copy.sessions.map((s) => s.id);
  for (const s of copy.sessions) {
    if (!ids[s.id]) await made(s.id, (await json<{ id: string }>(deps, project(target, '/sessions'), { method: 'POST', body: { toolId: s.toolId, toolVersion: s.toolVersion, ...body(s) } })).id);
  }
  // A session that names another could not name the new one until both were made.
  for (const s of copy.sessions) {
    const text = JSON.stringify([s.inputs, s.meta]);
    if (state.linked.includes(s.id) || !sessionIds.some((other) => text.includes(other))) continue;
    const path = `/api/v1/sessions/${encodeURIComponent(ids[s.id]!)}`;
    const { rev } = await json<{ rev: number }>(deps, path);
    await json(deps, path, { method: 'PUT', body: { ...body(s), rev } });
    state.linked.push(s.id); await save(statePath, state);
  }
  for (const folder of copy.folders) for (const item of folder.items) {
    if (state.placed.includes(item.ref) || !ids[item.ref]) continue;
    await json(deps, project(target, `/folders/items/${item.kind}/${encodeURIComponent(ids[item.ref]!)}`), { method: 'PUT', body: { folderId: ids[folder.id] } });
    state.placed.push(item.ref); await save(statePath, state);
  }
  await save(statePath, { ...state, done: true });
  return { projectId: target, folders: copy.folders.length, sessions: copy.sessions.length, files: copy.files.length, missingTools, resumed: !!saved };
}

/** The two commands. Returns false for any other `lw projects` action. */
export async function runProjectCopy(sub: string | undefined, args: { target?: string; out?: string; name?: string; json?: boolean }, deps: CopyDeps, fail: (message: string) => never): Promise<boolean> {
  if (sub !== 'export' && sub !== 'import') return false;
  try {
    if (sub === 'export') {
      if (!args.target || !ID.test(args.target) || !args.out?.trim()) return fail('usage: lw projects export <project-id> --out <folder>');
      const copy = await exportProject(deps, args.target, args.out);
      if (args.json) console.log(JSON.stringify({ folder: args.out, sessions: copy.sessions.length, files: copy.files.length, folders: copy.folders.length, notIncluded: copy.notIncluded }));
      else {
        console.log(`Copied ${JSON.stringify(copy.name)} to ${args.out}: ${copy.sessions.length} sessions, ${copy.files.length} files, ${copy.folders.length} folders.`);
        console.log(`Not included: ${copy.notIncluded.join(', ')}. The project here is unchanged.`);
        console.log(`Next: lw login --base <other instance>, then lw projects import ${args.out} --base <other instance>`);
      }
    } else {
      if (!args.target) return fail('usage: lw projects import <folder> [--name <project name>]');
      const result = await importProject(deps, args.target, args.name ? { name: args.name } : {});
      if (args.json) console.log(JSON.stringify(result));
      else {
        console.log(`Made project ${result.projectId}: ${result.sessions} sessions, ${result.files} files, ${result.folders} folders. It is private to you until you share it.`);
        if (result.missingTools.length) console.log(`These tools are not on this instance, so their sessions will not open yet: ${result.missingTools.join(', ')}`);
      }
    }
  } catch (error) {
    fail(error instanceof ProjectCopyError ? error.message : `${sub} stopped: ${(error as Error).message}. Run the same command again to go on.`);
  }
  return true;
}
