// SPDX-License-Identifier: MPL-2.0
/**
 * Provider driver, console connect-card, CLI verb and maintainer runbook
 * contract:
 *   - parseOAuthCredential accepts documented OAuth blobs and rejects malformed ones;
 *   - publish-out capability is claimed only by drivers that implement it;
 *   - every driver declares its authKind and CLI consent flows stay within oauth kinds;
 *   - console PROVIDER_INTEGRATIONS covers every provider kind with valid driver options;
 *   - every `lw ...` command in maintainer runbooks exists in cli/lw.ts and never
 *     instructs `lw providers auth` for a kind without a registered consent flow;
 *   - every driver carrying LIVE-VERIFY debt and sampleShape has its runbook beside it;
 *   - parseConfig rejects invalid provider and blob configurations.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { PROVIDER_KINDS, type ProviderRecord } from '../server/src/catalog/providers/types.ts';
import { parseConfig } from '../server/src/config/instance.ts';
import { createProvider } from '../server/src/catalog/providers/registry.ts';
import { parseOAuthCredential } from '../server/src/catalog/providers/oauth.ts';
import { readConsoleSource } from './console-source.ts';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const DRIVERS = join(REPO, 'server', 'src', 'catalog', 'providers');
const RUNBOOK_DIR = 'server/src/catalog/providers/live-verify';
const RUNBOOKS = join(REPO, RUNBOOK_DIR);
const CLI_SRC = readFileSync(join(REPO, 'cli', 'lw.ts'), 'utf8');
const KINDS = PROVIDER_KINDS.filter((k) => k !== 'mock');

const OPTION_ALLOWLIST: Record<string, string[]> = {
  brandfolder: ['brandfolderId', 'baseUrl'],
  webdav: ['baseUrl', 'flavor', 'username', 'root', 'recursive', 'minGapMs'],
  s3: ['bucket', 'region', 'endpoint', 'prefix'],
  git: ['rawBase', 'manifestPath', 'authHeader'],
  dropbox: ['path'],
  gdrive: ['folderId'],
  o365: ['driveId', 'tenant', 'itemPath'],
  'optimizely-cmp': ['baseUrl', 'tokenUrl', 'publish'],
  imagerelay: ['baseUrl', 'tokenUrl', 'folderId', 'recursive'],
  canto: ['tenant', 'domain', 'baseUrl', 'tokenUrl', 'albumId', 'approvedStates', 'minGapMs'],
  'acquia-dam': ['baseUrl', 'query', 'approvedStatuses'],
  intelligencebank: ['platformUrl', 'folderId', 'approvedStates'],
  cloudinary: ['cloudName', 'region', 'assetFolder', 'pageSize', 'minGapMs', 'includeMetadata', 'approvedTag'],
  'orange-logic': ['baseUrl', 'query', 'formats', 'pageSize', 'minGapMs', 'storageOrigins', 'approvalField', 'approvedValues'],
  penpot: ['baseUrl', 'teamId', 'projectId', 'fileIds', 'format', 'scale', 'exporterUrl'],
};

const MIN_OPTIONS: Record<string, Record<string, unknown>> = {
  brandfolder: { brandfolderId: 'x' }, s3: { bucket: 'b' }, git: { rawBase: 'https://raw.example/o/r/main' },
  webdav: { baseUrl: 'https://cloud.example' },
  dropbox: {}, gdrive: { folderId: 'f' }, o365: { driveId: 'd' }, 'optimizely-cmp': { publish: true },
  imagerelay: {}, canto: { tenant: 'acme' }, 'acquia-dam': {}, intelligencebank: {}, penpot: { baseUrl: 'https://design.example' },
  cloudinary: { cloudName: 'test' }, 'orange-logic': { baseUrl: 'https://dam.example' },
};

const driverCaps = (kind: string) =>
  createProvider({ id: 't', kind, options: MIN_OPTIONS[kind] ?? {} } as unknown as ProviderRecord, undefined).capabilities;

const OAUTH_KINDS: string[] = KINDS.filter((k) => driverCaps(k).authKind === 'oauth');

const isPlaceholder = (t: string): boolean => /^[<[]/.test(t) || !/[a-z]/.test(t);

function lwCommands(md: string): Array<{ line: number; text: string }> {
  const found: Array<{ line: number; text: string }> = [];
  let fenced = false;
  md.split('\n').forEach((raw, i) => {
    const line = i + 1;
    if (raw.trimStart().startsWith('```')) { fenced = !fenced; return; }
    if (fenced) {
      const [body, ...note] = raw.split('#');
      const cmd = body!.trim().replace(/^\$\s+/, '');
      if (/^lw(\s|$)/.test(cmd)) found.push({ line, text: cmd });
      const inNote = /\blw\s.*$/.exec(note.join('#'));
      if (inNote) found.push({ line, text: inNote[0].trim() });
      return;
    }
    for (const m of raw.matchAll(/`([^`\n]+)`/g)) {
      const cmd = m[1]!.trim();
      if (/^lw(\s|$)/.test(cmd)) found.push({ line, text: cmd });
    }
  });
  return found;
}

function verbPath(text: string): { verb: string[]; sub: string[]; arg: string[] } {
  const tok = text.split(/\s+/).filter((t) => t.length > 0);
  const at = (i: number): string[] => {
    const t = tok[i];
    return t === undefined || t.startsWith('-') || isPlaceholder(t) ? [] : t.split('|');
  };
  return { verb: at(1), sub: at(2), arg: at(3) };
}

function cliCommands(src: string): { top: Set<string>; providers: Set<string>; usage: string[] } {
  const topAt = src.indexOf('switch (cmd) {');
  const provAt = src.indexOf("case 'providers': {");
  const subAt = src.indexOf('switch (sub) {', provAt);
  const usageAt = src.indexOf('usage: lw providers [', subAt);
  assert.ok(topAt > 0 && provAt > topAt && subAt > provAt && usageAt > subAt, 'cli/lw.ts still has the two-level command switch');
  const labels = (slice: string, indent: number): Set<string> =>
    new Set([...slice.matchAll(new RegExp(`\\n {${indent}}case '([a-z0-9-]+)':`, 'g'))].map((m) => m[1]!));
  const usage = /usage: lw providers \[([a-z0-9|-]+)\]/.exec(src.slice(usageAt));
  assert.ok(usage?.[1], 'cli/lw.ts providers usage line lists its verbs');
  return { top: labels(src.slice(topAt), 2), providers: labels(src.slice(subAt, usageAt), 6), usage: usage[1].split('|') };
}

function oauthFlowKinds(src: string): string[] {
  const at = src.indexOf('function oauthFlowFor(');
  const end = src.indexOf('\n  return null;', at);
  assert.ok(at > 0 && end > at, 'cli/lw.ts still has oauthFlowFor with its null tail');
  return [...src.slice(at, end).matchAll(/kind === '([a-z0-9-]+)'/g)].map((m) => m[1]!);
}

const runbookPages = (): Array<{ kind: string; file: string; path: string }> =>
  readdirSync(RUNBOOKS).filter((f) => f.endsWith('.md'))
    .map((f) => ({ kind: f.slice(0, -'.md'.length), file: `${RUNBOOK_DIR}/${f}`, path: join(RUNBOOKS, f) }));

function kindsById(md: string): Map<string, string> {
  const byId = new Map<string, string>();
  for (const m of md.matchAll(/lw providers add ([a-z0-9][a-z0-9-]*)[^\n]*--kind ([a-z0-9-]+)/g)) {
    byId.set(m[1]!, m[2]!);
  }
  return byId;
}

const baseCfg = (extra: Record<string, unknown>): string =>
  JSON.stringify({ instance: { name: 'T', baseUrl: 'http://localhost', pack: '/tmp/pack' }, dev: { enabled: true }, ...extra });

test('the documented OAuth credential shape is exactly what the code accepts', () => {
  const cred = parseOAuthCredential(JSON.stringify({ clientId: 'c', clientSecret: 's', refreshToken: 'r' }));
  assert.equal(cred.clientId, 'c');
  assert.equal(cred.refreshToken, 'r');
  parseOAuthCredential(JSON.stringify({ clientId: 'c', refreshToken: 'r' }));
  assert.throws(() => parseOAuthCredential('not json'));
  assert.throws(() => parseOAuthCredential(JSON.stringify({ clientId: 'c' })), /refreshToken/i);
  assert.throws(() => parseOAuthCredential(undefined));
});

test('publish-out is claimed only where the driver supports it', () => {
  for (const kind of KINDS) {
    const rec = { id: 't', kind, options: MIN_OPTIONS[kind] } as unknown as ProviderRecord;
    const driver = createProvider(rec, undefined);
    const canPublish = driver.capabilities.publish === true;
    assert.equal(canPublish, kind === 'optimizely-cmp', `${kind} publish capability`);
  }
});

test('every driver declares its authKind, and CLI consent flows stay within the oauth kinds', () => {
  for (const kind of KINDS) {
    const auth = driverCaps(kind).authKind;
    assert.ok(auth === 'oauth' || auth === 'credential', `${kind} declares authKind oauth|credential, got ${String(auth)}`);
  }
  assert.equal(driverCaps('mock').authKind, 'none', 'mock is the one credential-free kind');
  assert.ok(OAUTH_KINDS.length >= 3, 'the oauth set derives non-trivially from the drivers');
  for (const k of oauthFlowKinds(CLI_SRC)) {
    assert.ok(OAUTH_KINDS.includes(k), `cli/lw.ts oauthFlowFor registers "${k}", whose driver does not declare authKind 'oauth'`);
  }
});

function consoleCards(): Array<{ kind: string; options: string | undefined; unconfirmed: string | undefined }> {
  const consoleSrc = readConsoleSource();
  const at = consoleSrc.indexOf('const PROVIDER_INTEGRATIONS = [');
  assert.ok(at > 0, 'the console declares PROVIDER_INTEGRATIONS');
  const end = consoleSrc.indexOf('\n];', at);
  assert.ok(end > at, 'the PROVIDER_INTEGRATIONS array closes');
  return consoleSrc.slice(at, end).split('\n').flatMap((line) => {
    const kind = /\{ kind: '([a-z0-9-]+)'/.exec(line)?.[1];
    return kind ? [{ kind, options: /\boptions: '([^'\n]*)'/.exec(line)?.[1], unconfirmed: /\bunconfirmed: '([^'\n]+)'/.exec(line)?.[1] }] : [];
  });
}

test('a source not confirmed against a live service says so on its connect card', () => {
  // Every kind with a maintainer runbook still has a live pass to run, except
  // Brandfolder, whose endpoints and field names were confirmed on 8 December 2026.
  // Penpot and Optimizely CMP have no runbook and carry the same note in their guides.
  const expected = [...runbookPages().map(({ file }) => file.replace(/^.*\//, '').replace(/\.md$/, '')).filter((kind) => PROVIDER_KINDS.includes(kind as never) && kind !== 'brandfolder'), 'penpot', 'optimizely-cmp'];
  assert.deepEqual(consoleCards().filter((c) => c.unconfirmed).map((c) => c.kind).sort(), expected.sort());
});

test('the console offers a connect card for every provider kind', () => {
  const cards = consoleCards().map((c) => c.kind);
  assert.deepEqual([...cards].sort(), [...PROVIDER_KINDS].sort(), 'PROVIDER_INTEGRATIONS covers every provider kind exactly once');
});

test('each console connect card suggests options its driver reads', () => {
  for (const { kind, options } of consoleCards()) {
    assert.ok(options !== undefined, `the ${kind} card carries an options hint`);
    let parsed: Record<string, unknown>;
    try { parsed = JSON.parse(options) as Record<string, unknown>; } catch { assert.fail(`the ${kind} card's options hint is not valid JSON: ${options}`); }
    if (kind !== 'mock') {
      const allowed = OPTION_ALLOWLIST[kind];
      assert.ok(allowed, `OPTION_ALLOWLIST has an entry for ${kind}`);
      for (const key of Object.keys(parsed)) {
        assert.ok(allowed.includes(key), `the ${kind} card suggests options.${key}, which the driver does not read (it reads ${allowed.join(', ')})`);
      }
    }
    assert.doesNotThrow(() => createProvider({ id: 't', kind, options: parsed } as unknown as ProviderRecord, undefined),
      `the ${kind} driver can be built from the card's options hint`);
  }
});

test('every lw command in the maintainer runbooks exists in cli/lw.ts', () => {
  const { top, providers, usage } = cliCommands(CLI_SRC);
  assert.ok(top.has('providers'), 'parsed the top-level verbs');
  assert.ok(providers.has('list'), 'parsed the providers sub-verbs');
  assert.deepEqual([...usage].sort(), [...providers].sort(), 'the providers usage line lists exactly the sub-verbs the switch handles');
  const pages = runbookPages();
  assert.ok(pages.length >= 4, 'walked the maintainer runbooks');
  for (const { file, path } of pages) {
    for (const { line, text } of lwCommands(readFileSync(path, 'utf8'))) {
      const { verb, sub } = verbPath(text);
      for (const v of verb) {
        assert.ok(top.has(v), `${file}:${line} documents "lw ${v}", which no case in cli/lw.ts handles: ${text}`);
      }
      if (!verb.includes('providers')) continue;
      for (const s of sub) {
        assert.ok(providers.has(s), `${file}:${line} documents "lw providers ${s}", which the providers switch in cli/lw.ts does not handle: ${text}`);
      }
    }
  }
});

test('no runbook instructs lw providers auth for a kind the CLI cannot drive', () => {
  const flowKinds = oauthFlowKinds(CLI_SRC);
  assert.ok(flowKinds.length > 0, 'oauthFlowFor registers at least one kind');
  const declared = /const OAUTH_FLOW_KINDS = \[([^\]]+)\]/.exec(CLI_SRC);
  assert.ok(declared?.[1], 'cli/lw.ts declares OAUTH_FLOW_KINDS');
  assert.deepEqual([...declared[1].matchAll(/'([a-z0-9-]+)'/g)].map((m) => m[1]), flowKinds, 'OAUTH_FLOW_KINDS matches oauthFlowFor');
  for (const { kind: pageKind, file, path } of runbookPages()) {
    const md = readFileSync(path, 'utf8');
    const declaredKinds = kindsById(md);
    for (const { line, text } of lwCommands(md)) {
      const { verb, sub, arg } = verbPath(text);
      if (!verb.includes('providers') || !sub.includes('auth') || !arg[0]) continue;
      const kind = declaredKinds.get(arg[0]) ?? pageKind;
      assert.ok(flowKinds.includes(kind), `${file}:${line} instructs "lw providers auth" for kind ${kind}: ${text}`);
    }
  }
});

test('every driver hardened for tenant day has its maintainer runbook beside it', () => {
  const promised: string[] = [];
  for (const f of readdirSync(DRIVERS).filter((n) => n.endsWith('.ts'))) {
    const src = readFileSync(join(DRIVERS, f), 'utf8');
    const header = src.slice(0, src.indexOf('*/') + 2);
    if (!header.startsWith('/**') || !header.includes('LIVE-VERIFY')) {
      assert.ok(!/async sampleShape\(/.test(src), `${f} implements sampleShape but its header block declares no LIVE-VERIFY debt`);
      continue;
    }
    const kind = f.slice(0, -3);
    const runbook = `live-verify/${kind}.md`;
    if (!/async sampleShape\(/.test(src)) {
      assert.ok(!header.includes(runbook), `${f} header points at ${runbook} but the driver has no sampleShape`);
      continue;
    }
    promised.push(`${kind}.md`);
    assert.ok(existsSync(join(DRIVERS, runbook)), `${f} carries LIVE-VERIFY debt and a shape report, so ${RUNBOOK_DIR}/${kind}.md must exist`);
    assert.ok(header.includes(runbook), `${f} header must name ${runbook}`);
  }
  assert.ok(promised.length >= 4, `expected the DAM drivers to promise runbooks, got ${promised.length}`);
  for (const f of readdirSync(RUNBOOKS).filter((n) => n.endsWith('.md'))) {
    assert.ok(promised.includes(f), `${RUNBOOK_DIR}/${f} belongs to no driver that promises it`);
  }
});

test('parseConfig rejects the failure modes operators hit', () => {
  assert.throws(() => parseConfig(baseCfg({ catalogProviders: [{ id: 'x', kind: 'bogus', label: 'l' }] })), /unknown catalog provider kind/);
  assert.throws(() => parseConfig(baseCfg({ catalogProviders: [{ id: 'x', kind: 's3' }] })), /needs a label/);
  assert.throws(() => parseConfig(baseCfg({ blobs: { driver: 'floppy' } })), /blobs\.driver/);
  assert.throws(() => parseConfig(baseCfg({ blobs: { driver: 's3' } })), /requires blobs\.s3\.bucket/);
});
