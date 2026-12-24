/**
 * Standalone entry - node:http around the app handler. The same handler
 * wraps into a Vercel function (deploy/vercel, when the trial project lands)
 * and the container image unchanged.
 *
 *   LW_CONFIG=./instance.json PORT=8787 node server/src/main.ts
 */
import { createServer } from 'node:http';
import { loadConfig, loadSecrets, parseAutoMigrate } from './config/instance.ts';
import { createMemoryStore } from './store/memory.ts';
import { createPostgresStore } from './store/postgres.ts';
import { createMemoryBlobStore } from './blobs/memory.ts';
import { createPostgresBlobStore } from './blobs/postgres.ts';
import { createS3BlobStore } from './blobs/s3.ts';
import { runMigrations, pendingMigrations, migrationDatabaseUrl } from './store/migrate.ts';
import { buildApp } from './api/app.ts';
import type { EdgePurgeOutbox } from './edge/outbox.ts';
import type { UpdateChecker } from './updates/checker.ts';
import { parseBackgroundPollMs, parseRenderConcurrency, type RenderRunner } from './renders/runner.ts';
import type { EventSender } from './events/sender.ts';
import { DEFAULT_DELIVERY_POLL_MS, type DeliveryScheduler } from './delivery/scheduler.ts';
import { RESULTS_POLL_MS, type ResultCollector } from './delivery/results.ts';
import { createCollabGateway } from './collab/gateway.ts';
import { createWorkspaceGateway } from './collab/workspace-gateway.ts';
import { createWorkspacePresenceRegistry } from './agents/presence-bridge.ts';
import { createNearbyRegistry } from './collab/nearby.ts';
import { createSiemForwarder } from './observability/siem.ts';
import { createOtel, setProcessOtel } from './observability/otel.ts';
import { otelConfigFromEnv, printableEndpoint, SIGNALS } from './observability/otel-config.ts';
import { auditTimedPurge, runRetention } from './audit/retention.ts';
import { approvalArtifactPolicy, scheduleApprovalArtifactSweep } from './approvals/export-review.ts';
import { scheduleDiscardedSubmissionSweep } from './catalog/submit.ts';
import { scheduleProjectFileSweep } from './projects/files.ts';
import { scheduleUploadSweep } from './uploads/scoped.ts';
import { scheduleDeliveryFileSweep } from './delivery/upkeep.ts';
import { scheduleRenderOutputSweep } from './renders/retention.ts';
import { administratorAddresses, createNotifier } from './notify/notify.ts';
import { notifyOffloadAlerts } from './observability/offload-trigger.ts';
import { expiringCredentials } from './catalog/credential-expiry.ts';
import { auditHead } from './audit/head.ts';
import { deriveAuditMacKey, retiredKeyNote } from './audit/chain.ts';
import { checkShellDist } from './lib/shell-dist.ts';
import { shellDirectory } from './lib/shell-release.ts';
import { assessSetup } from './setup/checks.ts';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { grantNeverMatches } from './rbac/grant-shape.ts';
import { sweepProgrammeEnds } from './programmes/people-routes.ts';
import { PROGRAMME_SWEEP_MS, sweepScheduledExits } from './programmes/exit-schedule.ts';
import { exitRightsChoices } from './programmes/rights.ts';
import { createPeopleNotifier } from './notify/people.ts';
import { noticeContext } from './access/messages.ts';
import { recheckDomains, sweepDomainRules } from './programmes/domain-routes.ts';
import { sweepFolderRules } from './programmes/folder-routes.ts';
import { setCompanyProgrammes } from './programmes/types.ts';
import { resolveTxt } from 'node:dns/promises';
import { validateConfigDocument, buildConfigDocument, diffConfigDocument, commitConfigApply, canonicalHash, diffSummary } from './policy/config-doc.ts';
import { assertSupportedWorkNode } from './lib/safe-json.ts';

assertSupportedWorkNode();
const config = loadConfig();
const secrets = loadSecrets(process.env, config);

// OpenTelemetry export (observability/otel.ts): only when an OTLP endpoint is
// set in the standard OTEL_* variables. Built before the stores so their
// database pools can be traced. Endpoints print without userinfo or query, and
// headers (often a credential) never print.
const workVersion = (() => {
  try { return String(JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version ?? 'unknown'); }
  catch { return 'unknown'; }
})();
const otelSettings = otelConfigFromEnv(process.env, workVersion);
for (const note of otelSettings.notes) console.warn(`[lolly-work] WARNING otlp: ${note}`);
const otel = createOtel(otelSettings.config);
setProcessOtel(otel);
if (otelSettings.config) {
  const cfg = otelSettings.config;
  const sent = SIGNALS.flatMap(signal => { const e = cfg[signal]; return e ? [`${signal} to ${printableEndpoint(e.url)} (${e.protocol})`] : []; });
  console.log(`[lolly-work] otlp export: ${sent.join('; ')}; service.name=${String(cfg.resource['service.name'])}`);
}
const setup = await assessSetup(config, secrets, !!process.env.DATABASE_URL?.trim());
if (!setup.ready) {
  for (const check of setup.checks.filter(check => check.status === 'fail')) console.error(`[lolly-work] ${check.id}: ${check.message}`);
  for (const tool of setup.pack.tools.filter(tool => !tool.valid)) console.error(`[lolly-work] tool ${tool.id}: ${tool.diagnostics.join(' ')}`);
  throw new Error('Production setup validation failed. Correct the reported settings before starting.');
}
// A production warning is a setting that boots but deserves a decision (an
// open sign-in admission policy, today). Say it once at boot.
if (setup.mode === 'production') for (const check of setup.checks.filter(check => check.status === 'warning')) console.warn(`[lolly-work] WARNING ${check.id}: ${check.message}`);
console.log(`[lolly-work] deployment mode=${setup.mode}; storage=${process.env.DATABASE_URL ? 'postgres' : 'memory'}${setup.mode === 'evaluation' && !process.env.DATABASE_URL ? ' (lost on restart)' : ''}`);

// The pack is read lazily per request, so a wrong path used to boot cleanly and
// then serve an empty catalog with no signal anywhere. Say it once at boot. The
// same goes for a path lacking both supported layouts: a profiles.json
// checkout or a materialized tools/ and catalog/ tree.
const packRoot = resolve(config.instance.pack);
if (!existsSync(packRoot)) {
  console.warn(`[lolly-work] WARNING — no pack at ${packRoot} (instance.pack = "${config.instance.pack}"). The catalog will be empty until this path exists; packs/demo ships in this repo.`);
} else if (!existsSync(join(packRoot, 'profiles.json')) && (!existsSync(join(packRoot, 'tools')) || !existsSync(join(packRoot, 'catalog')))) {
  console.warn(`[lolly-work] WARNING - ${packRoot} is not laid out as a pack (instance.pack = "${config.instance.pack}"): expected profiles.json or tools/ and catalog/, which an extracted .lolly carries and packs/demo ships. Every tool manifest read will miss, so the catalog is empty and a tool policy reaches the shell only for the input ids it names. Point instance.pack at an extracted pack, or run scripts/demo.ts, which builds that view of a Lolly checkout.`);
}

// The dev provider is a passwordless bypass of OIDC. An instance that has a real
// issuer AND leaves it on is almost always a half-finished cutover, and nothing
// else in the system would ever mention it.
if (config.dev.enabled && config.idp.issuer) {
  console.warn(`[lolly-work] WARNING — dev.enabled is true while idp.issuer is set (${config.idp.issuer}). /api/auth/dev is a passwordless admin bypass and is still live. Set "dev": { "enabled": false } before exposing this instance.`);
}
// hooks.js from the pack runs in-process on the fast path when this is on. It
// is meant for the curated demo pack; with any other pack the render path runs
// code the operator did not write, so say so every boot.
if (config.render.allowHooksInFastPath && !/(^|[\\/])packs[\\/]demo[\\/]?$/.test(resolve(config.instance.pack))) {
  console.warn(`[lolly-work] WARNING — render.allowHooksInFastPath is true for pack ${resolve(config.instance.pack)}. The in-process render path will run that pack's hooks.js (in a node:vm context, which limits but does not isolate). Set it false unless you curate every tool in the pack, and use the Chromium worker for the rest.`);
}
if (config.dev.enabled && config.proxyAuth.enabled) {
  console.warn(`[lolly-work] WARNING — dev.enabled is true while proxyAuth is enabled (${config.proxyAuth.displayName}). /api/auth/dev is a passwordless admin bypass and is still live. Set "dev": { "enabled": false } before exposing this instance.`);
}

// Governance UX must not silently vanish: under a non-open access mode, a shell
// dist that is missing or predates the org/ governance module would serve
// employees WITHOUT the session gate + locked-input UX - the instance looks
// governed while the shell enforces nothing. Refuse to start instead (same
// posture as the pending-schema guard below); LW_ALLOW_STALE_SHELL=1 downgrades
// the refusal to a loud warning for dev/dogfooding.
if (config.instance.shellDir && config.policy.defaultAccessMode !== 'open') {
  const shell = checkShellDist(shellDirectory(config.instance)!);
  if (!shell.present || !shell.hasOrgConfig) {
    const why = shell.present
      ? `shell dist at ${config.instance.shellDir} predates the org governance module (no org-config marker in assets/*.js)`
      : `no shell dist at ${config.instance.shellDir} (index.html missing)`;
    if (process.env.LW_ALLOW_STALE_SHELL === '1') {
      console.warn(`[lolly-work] WARNING — ${why}; serving it anyway (LW_ALLOW_STALE_SHELL=1). This shell enforces NO session gate or locked-input UX.`);
    } else {
      console.error(`[lolly-work] REFUSING TO START — ${why}. Access mode is '${config.policy.defaultAccessMode}' but this shell cannot enforce it: employees would get no session gate or locked-input UX.`);
      console.error('[lolly-work] Rebuild the shell (pnpm run build:web in the OSS repo) and redeploy it, or set LW_ALLOW_STALE_SHELL=1 to serve the stale dist with a loud warning.');
      process.exit(1);
    }
  }
}
// DATABASE_URL → Postgres; unset → memory store (evaluation semantics: boot,
// click around, gone on restart). With Postgres, LW_AUTO_MIGRATE (default true)
// keeps the single-node one-command deploy by auto-applying at boot; set it false
// for HA rollouts, where the server runs no DDL and refuses to start on a pending
// schema (migrate explicitly with `pnpm run migrate` / `lw migrate` first).
// Migrations run over DATABASE_URL_UNPOOLED when it is set (Neon documents them
// as a job for the direct connection; store/migrate.ts migrationDatabaseUrl);
// the store always uses DATABASE_URL.
const databaseUrl = process.env.DATABASE_URL;
const store = databaseUrl
  ? await (async () => {
      const migrationUrl = migrationDatabaseUrl() ?? databaseUrl;
      if (parseAutoMigrate()) {
        const applied = await runMigrations(migrationUrl);
        if (applied.length) console.log(`[lolly-work] migrations applied: ${applied.join(', ')}`);
      } else {
        const pending = await pendingMigrations(migrationUrl);
        if (pending.length) {
          console.error(`[lolly-work] REFUSING TO START — ${pending.length} pending migration(s): ${pending.join(', ')}`);
          console.error('[lolly-work] LW_AUTO_MIGRATE is off. Run `pnpm run migrate` (or `lw migrate`) against this database, then restart.');
          process.exit(1);
        }
        console.log('[lolly-work] schema current (auto-migrate off)');
      }
      return createPostgresStore(databaseUrl);
    })()
  : createMemoryStore();
store.setAuditMacKey?.(deriveAuditMacKey(secrets.session));

// Optional one-command governance seed (plan Rec 2): apply a policy-as-code
// document at boot. Trusted (filesystem access), so it bypasses the owner-only
// HTTP guard and may seed owner-only grants; it never enables providers or stores
// credentials (those aren't in the document). Idempotent - safe to leave set.
if (process.env.LW_SEED_CONFIG) {
  const parsed = validateConfigDocument(JSON.parse(readFileSync(process.env.LW_SEED_CONFIG, 'utf8')));
  if ('errors' in parsed) throw new Error(`LW_SEED_CONFIG invalid: ${parsed.errors.join('; ')}`);
  const current = await buildConfigDocument(store);
  const configIds = new Set((await store.listProviders()).filter((p) => p.managedBy === 'config').map((p) => p.id));
  const diff = diffConfigDocument(current, parsed.doc, { prune: false }, configIds);
  if (diff.conflicts.length) throw new Error(`LW_SEED_CONFIG touches config-managed providers: ${diff.conflicts.join(', ')}`);
  // A grant that can never match is skipped with a warning rather than stopping
  // the boot: storing it would change nothing but the console table.
  diff.grants.create = diff.grants.create.filter((g) => {
    const why = grantNeverMatches(g);
    if (why) console.warn(`LW_SEED_CONFIG: skipped ${g.principal} ${g.action} ${g.resource}: ${why}`);
    return !why;
  });
  await commitConfigApply(store, diff, 'system');
  await store.appendAudit({ at: new Date().toISOString(), actor: 'system', action: 'config.apply', subject: `config:${canonicalHash(parsed.doc).slice(0, 16)}`, payload: { seed: true, ...diffSummary(diff) } });
  console.log('[lolly-work] applied LW_SEED_CONFIG');
}

// Live collaboration rides the SAME server as the router - nothing in the HTTP
// app handles `upgrade`, so the collab gateway hooks it here and path-matches
// like a route (plans/14 §6, OSS plans/100 §7). Any upgrade that is not a collab
// socket is destroyed rather than left hanging. Built BEFORE `buildApp` so its
// room registry can be injected into the HTTP app as `listCollabRooms` - the
// admin console's `GET /api/v1/collab/rooms` (see app.ts's `AppDeps`).
const collab = createCollabGateway({ config, store, secrets });
const workspacePresence = createWorkspacePresenceRegistry();
const workspace = createWorkspaceGateway({
  config,
  store,
  secrets,
  presence: workspacePresence,
  projectPresence: id => collab.projectPresence(id),
});

// Instance-mediated "nearby" (plans/26 §8): an in-memory presence registry, wired
// ONLY here in the long-lived process. The Vercel function never constructs it, so
// the two `/api/v1/collab/nearby` routes answer 501 there - an in-memory registry
// cannot span function instances (app.ts's `AppDeps.nearby`).
const nearby = createNearbyRegistry();

// BlobStore for instance-owned catalog bytes (plans/26 §2, plans/27 §5): the
// configured driver - s3 (any S3-compatible store) when chosen, else the PG
// default (zero moving parts), else memory when there is no database at all.
const s3Blobs = config.blobs.driver === 's3'
  ? createS3BlobStore(
      config.blobs.s3 ?? (() => { throw new Error('blobs.driver is "s3" but blobs.s3 config is missing'); })(),
      process.env.LW_BLOBS_S3_CREDENTIAL,
    )
  : undefined;
const blobs = s3Blobs
  ?? (databaseUrl
    ? await createPostgresBlobStore(databaseUrl)
    : createMemoryBlobStore());
// Probe the S3 store now rather than on the first upload, so the log says
// whether it keeps object metadata (blobs/s3.ts). A failed probe is retried
// by the first write, which then fails visibly if the store still refuses.
if (s3Blobs) {
  void s3Blobs.metadata().then(
    (mode) => console.log(mode === 'native'
      ? '[lolly-work] s3 blobs: the store keeps content types and metadata'
      : '[lolly-work] s3 blobs: the store drops content types and metadata; keeping them in .lolly-meta/ records beside each blob'),
    (error: Error) => console.warn(`[lolly-work] s3 blobs: metadata probe failed (${error.message}); the first write will try again`),
  );
}

// LW_BACKGROUND_POLL_MS: how often the durable render and automation runners
// look for queued work. Unset keeps 1 s; 0 sets no timer (work is still picked
// up at boot and on submission), which lets a database that scales to zero
// sleep while nobody uses the instance (deploy/vm/README.md). A pending job
// callback still sets a single timer for its next attempt, so the database may
// be woken for up to about 45 minutes after a job with a callback settles.
const backgroundPollMs = parseBackgroundPollMs(process.env.LW_BACKGROUND_POLL_MS);
if (backgroundPollMs !== undefined) console.log(`[lolly-work] background poll ${backgroundPollMs === 0 ? 'off (work runs on submission)' : `every ${backgroundPollMs} ms`}`);
// LW_RENDER_CONCURRENCY: how many durable renders this process drives at once.
// Unset keeps 2. Size it to the worker slots it should keep busy.
const renderConcurrency = parseRenderConcurrency(process.env.LW_RENDER_CONCURRENCY);
if (renderConcurrency !== undefined) console.log(`[lolly-work] durable render concurrency ${renderConcurrency}`);
if (config.render.worker.dispatch === 'pull') console.log('[lolly-work] render worker dispatch: pull (workers lease jobs over /api/internal/render/lease)');
let renderRunner: RenderRunner | undefined;
let deliveryScheduler: DeliveryScheduler | undefined;
let resultCollector: ResultCollector | undefined;
let eventSender: EventSender | undefined;
let edgeOutbox: EdgePurgeOutbox | undefined;
let updateChecker: UpdateChecker | undefined;
const app = buildApp({ config, store, secrets, blobs, otel, listCollabRooms: () => collab.snapshot(), projectPresence: id => collab.projectPresence(id), nearby, agentRooms: collab.agents,
  workspacePresence,
  // A saved comment write tells the people in that session's live room (plan 76 M4).
  roomEvents: (id, frame) => collab.notifyComment(id, frame),
  // Version restores go through the live room, like an agent's edits (plan 76 M4).
  versionRooms: collab.versions,
  collabSocketTicket: (cookie, id) => collab.issueSocketTicket(cookie, id),
  onRenderRunner: (runner) => { renderRunner = runner; },
  onDeliveryScheduler: (scheduler) => { deliveryScheduler = scheduler; },
  onEventSender: (sender) => { eventSender = sender; },
  onResultCollector: (collector) => { resultCollector = collector; },
  onEdgeOutbox: (outbox) => { edgeOutbox = outbox; },
  onUpdateChecker: (checker) => { updateChecker = checker; },
  workVersion,
  ...(backgroundPollMs !== undefined ? { backgroundPollMs } : {}),
  ...(renderConcurrency !== undefined ? { renderConcurrency } : {}),
});
// Poll persisted requests at boot as well as after submission. Other replicas
// may run the same loop: the store owns claims and fencing.
renderRunner?.start();
if (deliveryScheduler && backgroundPollMs !== 0) {
  void deliveryScheduler.tick().catch((err: Error) => console.error(`[lolly-work] scheduled delivery sweep failed: ${err.message}`));
  if (backgroundPollMs === undefined) {
    const { tick, stop } = deliveryScheduler;
    const timer = setInterval(() => {
      void tick().catch((err: Error) => console.error(`[lolly-work] scheduled delivery sweep failed: ${err.message}`));
    }, DEFAULT_DELIVERY_POLL_MS);
    timer.unref();
    deliveryScheduler = { tick, stop: () => { stop(); clearInterval(timer); } };
  }
}
if (backgroundPollMs !== 0) eventSender?.start(backgroundPollMs);
if (backgroundPollMs !== 0 && config.delivery.results) {
  setInterval(() => {
    void resultCollector?.sweep().catch((err: Error) => console.error(`[lolly-work] reading post results failed: ${err.message}`));
  }, RESULTS_POLL_MS).unref();
}
// The release check (updates/checker.ts): the published chart index, once a day
// with jitter, first a few minutes after boot. Off with updates.check false.
if (updateChecker?.settings.check) {
  updateChecker.start();
  console.log(`[lolly-work] release check: daily, ${updateChecker.settings.channel} channel, ${new URL(updateChecker.settings.feedUrl).origin}`);
} else {
  console.log('[lolly-work] release check: off');
}
// Edge purges (edge/outbox.ts): only when instance.json configures a provider.
// The outbox wakes itself when a row falls due, so an idle instance sets no timer.
if (edgeOutbox) {
  edgeOutbox.start();
  console.log(`[lolly-work] edge providers: ${config.edge.providers.map(p => `${p.id} (${p.kind}${p.publicOnly ? ', public only' : ''}) ${p.hostnames.join(',')}`).join('; ')}`);
}

// External anchoring of the audit chain (plan Rec 5): emit the head hash so any
// log pipeline captures it off-box. On by default (boot + hourly); intervalMinutes
// 0 disables the timer. Unref'd so it never keeps the process alive on shutdown.
const logAuditHead = async () => {
  const h = await auditHead(store, deriveAuditMacKey(secrets.session));
  // A retired-key boundary (audit/retire.ts) keeps intact=true and says so:
  // "intact=true (12 rows signed with a retired key before <ISO time>)".
  console.log(`[lolly-work] audit head seq=${h.seq} hash=${h.hash} count=${h.count} intact=${h.chainIntact}${retiredKeyNote(h)}`);
};
if (config.audit.headLog.onBoot) await logAuditHead();
if (config.audit.headLog.intervalMinutes > 0) {
  setInterval(() => void logAuditHead(), config.audit.headLog.intervalMinutes * 60_000).unref();
}

// Partner programme end dates (plans/82 M1 part 2): a membership whose end
// date has passed loses its programme and company groups. Every minute, so
// access ends on time without anyone remembering to do it. A serverless
// deploy crons POST /api/v1/programmes/sweep instead.
// The same pass ends partner domain rules past their end date and looks up
// the DNS proof of each partner domain that is due (hourly while waiting for
// the record, daily once found; plans/82 M1 part 2b).
const sweepAudit = (actor: string, action: string, subject: string, payload?: Record<string, unknown>) =>
  store.appendAudit({ at: new Date().toISOString(), actor, action, subject, ...(payload ? { payload } : {}) });
// Scheduled ends of a programme or company and the notice before them
// (plans/82 M5) run in the same pass.
const sweepPeople = createPeopleNotifier({ store, config, notifier: createNotifier({ config, secrets }) });
const sweepEnds = async (): Promise<number> => {
  // Each replica reloads which programme each company is in (input rules).
  setCompanyProgrammes(await store.listCompanies());
  await sweepDomainRules(store, sweepAudit);
  await sweepFolderRules(store, sweepAudit);
  const ended = await sweepProgrammeEnds(store, sweepAudit);
  // A scheduled exit withdraws the partnership's share anyway choices, as one
  // run by hand does (plans/82 M4 and M5).
  await sweepScheduledExits({ store, audit: sweepAudit, people: sweepPeople, context: (now) => noticeContext(config, now), rights: exitRightsChoices(store) });
  await recheckDomains(store, sweepAudit, resolveTxt);
  return ended;
};
await sweepEnds().catch((e: Error) => console.error(`[lolly-work] programme end sweep failed: ${e.message}`));
setInterval(() => void sweepEnds().catch((e: Error) => console.error(`[lolly-work] programme end sweep failed: ${e.message}`)), PROGRAMME_SWEEP_MS).unref();

// Retention (plans/35 wave 3): boot + daily, only when a policy is stated.
// The same runRetention the POST /api/v1/retention/run route calls, so a
// serverless deploy crons the route with a service token and gets identical
// behaviour.
const { telemetryDays, auditDays, deletedDocumentsDays } = config.policy.retention;
if (telemetryDays > 0 || auditDays > 0 || deletedDocumentsDays > 0) {
  const runIt = async (): Promise<void> => {
    const r = await runRetention({ config, store });
    if (r.telemetryTrimmed || r.auditTrimmed || r.documentsPurged) {
      console.log(`[lolly-work] retention: trimmed ${r.telemetryTrimmed} telemetry, ${r.auditTrimmed} audit, purged ${r.documentsPurged ?? 0} deleted document(s)`);
    }
    await auditTimedPurge(store, r, new Date().toISOString());
  };
  await runIt();
  setInterval(() => void runIt().catch((e: Error) => console.error(`[lolly-work] retention failed: ${e.message}`)), 24 * 60 * 60 * 1000).unref();
}

// Expired project-file uploads (plans/74): boot + daily, whatever the retention
// policy says. The run above has no BlobStore, so this is the only timed sweep;
// POST /api/v1/retention/run still sweeps whenever it is called. The boot pass
// is not awaited: a large backlog must not hold up listening.
scheduleProjectFileSweep(store, blobs);
// Expired scoped uploads (uploads/scoped.ts) on the same schedule.
scheduleUploadSweep(store, blobs);
// Files of decided approval requests past their retention, on the same daily
// beat. Always scheduled: the same pass finishes removals whose deletion failed
// and removes withdrawn requests' files, with retention off as well.
scheduleApprovalArtifactSweep(store, blobs, approvalArtifactPolicy(config));
// Submissions that failed part-way and kept their bytes, on the same beat.
scheduleDiscardedSubmissionSweep(store, blobs);
// Durable render outputs (renders/retention.ts): only when the policy states a
// retention, on the same schedule, and only here, because it needs a process that lasts.
scheduleRenderOutputSweep(store, blobs, config.policy.retention.renderOutputDays);
// The file each settled delivery kept for a retry (delivery/upkeep.ts), on the same terms.
scheduleDeliveryFileSweep(store, blobs, config.policy.retention.deliveryFileDays);

// Credential expiry (plans/36 §2): the daily nudge beside the always-on
// surfaces (provider rows, console chip, the expiry-days gauge). Threshold-
// crossing only, so each stated expiry is mentioned a handful of times, never
// nagged daily; silent without notify egress, like everything notify-shaped.
// The blob offload trigger (plan 80 section 10) rides the same daily tick, so
// it wakes the database no more often: one email per alert per month, claimed
// in the database so replicas and restarts do not repeat it.
{
  const expiryNotifier = createNotifier({ config, secrets });
  const checkOffload = async (): Promise<void> => {
    await notifyOffloadAlerts({ blobs, notifier: expiryNotifier, baseUrl: config.instance.baseUrl,
      recipients: async () => administratorAddresses(await store.listUsers()) });
  };
  const checkExpiry = async (): Promise<void> => {
    const expiring = expiringCredentials(await store.listProviders());
    if (!expiring.length) return;
    const owners = (await store.listUsers()).filter((u) => u.role === 'owner' && !u.disabledAt);
    for (const e of expiring) {
      const when = e.daysLeft <= 0 ? 'has reached its stated expiry' : `expires in ${e.daysLeft} day(s)`;
      console.warn(`[lolly-work] provider credential ${when}: ${e.id} (${e.kind})`);
      expiryNotifier.email(owners.map((u) => u.email),
        `Provider credential ${e.daysLeft <= 0 ? 'expired' : 'expiring'}: ${e.label}`,
        `The credential for provider "${e.label}" (${e.id}, ${e.kind}) ${when} (${e.expiresAt.slice(0, 10)}).\n\nRotate it: ${config.instance.baseUrl}/admin#/providers`);
      expiryNotifier.event('provider.credential.expiring', { id: e.id, kind: e.kind, daysLeft: e.daysLeft, expiresAt: e.expiresAt });
    }
  };
  const offloadFailed = (e: Error): void => console.error(`[lolly-work] blob offload check failed: ${e.message}`);
  await checkExpiry();
  await checkOffload().catch(offloadFailed);
  setInterval(() => void checkExpiry().catch((e: Error) => console.error(`[lolly-work] credential expiry check failed: ${e.message}`))
    .then(() => checkOffload().catch(offloadFailed)), 24 * 60 * 60 * 1000).unref();
}

// SIEM forwarding (plans/35 wave 2): audit events pushed to the org's receiver
// in signed batches, replayed from the durable cursor on any failure. Long-
// lived server only, same reasoning as nearby - a function instance has no
// place to keep the loop (the growing lw_siem_lag gauge says so out loud, and
// a service token polling GET /api/v1/audit is the supported path there).
if (config.siem.url) {
  const siem = createSiemForwarder({ config, secrets, store });
  await siem.tick();
  siem.start();
  console.log(`[lolly-work] siem forwarding to ${config.siem.url} every ${config.siem.intervalSeconds}s`);
}

const port = Number(process.env.PORT ?? 8787);

const server = createServer((req, res) => void app(req, res));
server.on('upgrade', (req, socket, head) => {
  if (!collab.handleUpgrade(req, socket, head) && !workspace.handleUpgrade(req, socket, head)) socket.destroy();
});
server.listen(port, () => {
  console.log(`[lolly-work] ${config.instance.name} on :${port} (${config.policy.defaultAccessMode}, telemetry=${config.policy.telemetry}/${config.policy.telemetryAttribution})`);
});

// ORDERLY SHUTDOWN. `drain()` quiesces every live room into a session revision,
// and the gateway's own doc comment says "a host that wants the writes to LAND
// awaits this before exiting" - this is the host doing that. Without it every
// SIGTERM (a rolling deploy, a pod eviction, Ctrl-C) kills live rooms
// un-quiesced, and the crash-recovery fallback is bounded at SNAPSHOT_EVERY_OPS
// and is discarded outright if any ordinary PUT bumps the rev after the restart - 
// so up to 500 ops of collaborative work would go, silently, on a routine deploy.
//
// Deployments must give this time to run: set `terminationGracePeriodSeconds`
// (Helm) or `stop_grace_period` (compose, deploy/vm) above the worst-case drain
// (one revision write per live room).
let shuttingDown = false;
const shutdown = async (signal: string): Promise<void> => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[lolly-work] ${signal} — draining ${collab.rooms()} live collab room(s)`);
  server.close(); // stop accepting; in-flight requests finish
  edgeOutbox?.stop(); // queued purges stay in the outbox for the next process
  deliveryScheduler?.stop();
  updateChecker?.stop();
  // Save live rooms while render resources drain, including uninterruptible work.
  await Promise.all([renderRunner?.stop(), (async () => {
    try {
      await collab.drain();
    } catch (err) {
      console.error('[lolly-work] collab drain failed:', (err as Error)?.message ?? err);
    } finally {
      workspace.close();
      workspacePresence.close();
      collab.close();
    }
  })()]);
  console.log('[lolly-work] drained');
  // Write the buffered blob read tally, so a routine deploy keeps the month's figure.
  await blobs.flushUsage?.().catch((err: Error) => console.error(`[lolly-work] blob read tally not written: ${err.message}`));
  // Send the spans, log records and final metric reading still waiting, within
  // five seconds so a collector that is down cannot hold the exit.
  await otel.shutdown(5_000);
  process.exit(0);
};
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => void shutdown(signal));
}
