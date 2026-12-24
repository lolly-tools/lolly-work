import { parseProductionRequest, verifyProductionReport, ProductionError } from '../render/production.ts';
import { lockDifferences, lockRefusal } from '../render/lock.ts';
import { partnerLine } from '../render/record.ts';
import type { BlobStore } from '../blobs/types.ts';
import { sha256Hex } from '../lib/crypto.ts';
import { RenderResourceError, type RenderRecord, type RenderStore } from './types.ts';
import { evidenceHash, renderIdentity, type RenderEvidence, type RenderIdentity } from '../render/evidence.ts';
import { outputVerificationProblems, OutputVerificationError, verificationTarget, parseOutputVerification } from '../render/output-inspection.ts';
import { withoutServerPaths } from '../render/tool-load.ts';

export interface RenderExecution { bytes: Uint8Array; mime: string; cacheKey: string; evidence?: RenderEvidence; partner?: import('../render/record.ts').RenderPartner }

/** setInterval/setTimeout fire at once for a delay above this. */
const MAX_TIMER_MS = 2_147_483_647;

/** `LW_BACKGROUND_POLL_MS`, the interval at which a long-lived host's durable
 *  render and automation runners look for queued work. Unset or blank keeps
 *  their 1 s default (undefined); 0 turns the timer off. Throws on anything
 *  else that is not a whole number of milliseconds a timer can hold. */
export function parseBackgroundPollMs(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  const ms = Number(value.trim());
  if (!Number.isSafeInteger(ms) || ms < 0 || ms > MAX_TIMER_MS) {
    throw new Error(`LW_BACKGROUND_POLL_MS must be 0 (no timer) or a whole number of milliseconds up to ${MAX_TIMER_MS}`);
  }
  return ms;
}
/** The most durable renders one Work process may drive at once. */
export const MAX_RENDER_CONCURRENCY = 128;
/** What a runner uses when nothing sets it: renders at once, a claim's lease and an attempt's budget. */
export const RENDER_RUNNER_DEFAULTS = { concurrency: 2, leaseMs: 30_000, timeoutMs: 120_000 } as const;

/** `LW_RENDER_CONCURRENCY`, how many durable renders one Work process drives at
 *  once. Unset or blank keeps the runner's default of 2 (undefined). Size it to
 *  the worker slots it should keep busy (replicas times LW_RENDER_MAX_CONCURRENT):
 *  under push a render beyond them meets 503 RENDER_BUSY and a retry delay;
 *  under pull dispatch it waits in order for the next free worker. */
export function parseRenderConcurrency(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  const n = Number(value.trim());
  if (!Number.isSafeInteger(n) || n < 1 || n > MAX_RENDER_CONCURRENCY) {
    throw new Error(`LW_RENDER_CONCURRENCY must be a whole number from 1 to ${MAX_RENDER_CONCURRENCY}`);
  }
  return n;
}
export interface RenderRunnerOptions {
  store: RenderStore;
  blobs: BlobStore;
  execute: (record: RenderRecord, signal: AbortSignal) => Promise<RenderExecution>;
  concurrency?: number;
  leaseMs?: number;
  timeoutMs?: number;
  /** How often to look for queued work; default 1 s. 0 sets no timer: claims
   *  then run at start(), on kick() (a submission), after each finished render
   *  and once a retry delay has passed, so an idle host never queries its
   *  database on a clock. A request left behind by a crashed process waits for
   *  the next of those, or the next start. */
  pollMs?: number;
  retryDelayMs?: number;
  maxOutputBytes?: number;
  onError?: (error: unknown) => void;
  /** Runs after an attempt ends. A hint only: the store has already recorded the
   *  outcome and any callback it owes, and a process that stops before this runs
   *  loses nothing. The callback outbox uses this to look without waiting for its timer. */
  onSettled?: () => void;
}

/** Polls durable requests. At-least-once execution, fenced immutable publication. */
export class RenderRunner {
  private readonly active = new Set<Promise<void>>();
  private readonly controllers = new Map<string, AbortController>();
  private timer?: ReturnType<typeof setInterval>;
  private readonly wakeTimers = new Set<ReturnType<typeof setTimeout>>();
  private started = false;
  private claiming = false;
  private kickAgain = false;
  private claimFinished?: Promise<void>;
  private stopped = false;
  readonly concurrency: number;
  readonly leaseMs: number;
  readonly timeoutMs: number;
  private readonly options: RenderRunnerOptions;
  constructor(options: RenderRunnerOptions) {
    this.options = options;
    this.concurrency = options.concurrency ?? RENDER_RUNNER_DEFAULTS.concurrency;
    this.leaseMs = options.leaseMs ?? RENDER_RUNNER_DEFAULTS.leaseMs;
    this.timeoutMs = options.timeoutMs ?? RENDER_RUNNER_DEFAULTS.timeoutMs;
    if (!Number.isInteger(this.concurrency) || this.concurrency < 1 || this.concurrency > MAX_RENDER_CONCURRENCY) throw new Error(`render concurrency must be 1 to ${MAX_RENDER_CONCURRENCY}`);
    if (!Number.isFinite(this.leaseMs) || this.leaseMs < 30 || !Number.isFinite(this.timeoutMs) || this.timeoutMs < 1) throw new Error('invalid render lease/timeout');
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.stopped = false;
    const pollMs = this.options.pollMs ?? 1_000;
    if (pollMs > 0) {
      this.timer = setInterval(() => this.kick(), pollMs);
      this.timer.unref();
    }
    this.kick();
  }

  kick(): void { void this.tick().catch((error) => this.report(error)); }

  /** One bounded claim pass, useful to hosts and restart/conformance tests. */
  async tick(): Promise<void> {
    if (this.stopped) return;
    // A kick during a pass is kept, not dropped: that pass's claim may predate
    // a request committed meanwhile, and without a timer nothing else looks.
    if (this.claiming) { this.kickAgain = true; return; }
    this.claiming = true;
    this.kickAgain = false;
    let finishClaim!: () => void;
    this.claimFinished = new Promise<void>((resolve) => { finishClaim = resolve; });
    try {
      while (!this.stopped && this.active.size < this.concurrency) {
        const record = await this.options.store.claimRender(this.leaseMs);
        if (!record) break;
        if (this.stopped) {
          await this.options.store.settleRender(record.id, record.leaseToken!, {
            state: 'failed', error: { code: 'WORKER_STOPPED', message: 'worker stopped before execution' }, retryAfterMs: 0,
          });
          break;
        }
        const pending = this.run(record).catch((error) => this.report(error)).finally(() => {
          this.active.delete(pending);
          // A started runner claims the next queued request as soon as a slot
          // frees, so a backlog drains without waiting for the timer (or with none).
          if (this.started && !this.stopped) this.kick();
        });
        this.active.add(pending);
      }
    } finally {
      this.claiming = false; finishClaim();
      // A claim can exhaust abandoned renders, which owe callbacks. With a timer
      // the outbox looks on its own clock; without one this is its only cue.
      if (!this.timer) this.options.onSettled?.();
      if (this.kickAgain && !this.stopped) this.kick();
    }
  }

  /** Stop claims, abort execution, and wait for physical work to release its resources. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.started = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    for (const wake of this.wakeTimers) clearTimeout(wake);
    this.wakeTimers.clear();
    for (const controller of this.controllers.values()) controller.abort(new RenderResourceError('WORKER_STOPPED', 503, 'worker stopped'));
    await this.claimFinished;
    await Promise.all([...this.active]);
  }

  /** Call only after the store has committed the caller-authorized cancellation. */
  cancel(id: string): void {
    this.controllers.get(id)?.abort(new RenderResourceError('RENDER_CANCELLED', 409, 'render cancelled'));
  }

  stats(): { active: number; concurrency: number } {
    return { active: this.active.size, concurrency: this.concurrency };
  }

  /** Claim again once `ms` has passed: a transient failure's retry becomes
   *  claimable then, which a long or absent poll interval would not notice. */
  private wakeAfter(ms: number): void {
    if (!this.started || this.stopped) return;
    const wake = setTimeout(() => { this.wakeTimers.delete(wake); this.kick(); }, Math.min(ms + 10, MAX_TIMER_MS));
    wake.unref();
    this.wakeTimers.add(wake);
  }

  private report(error: unknown): void {
    if (this.options.onError) this.options.onError(error);
    else console.error('[lolly-work] render runner:', error instanceof Error ? error.message : String(error));
  }

  private async run(record: RenderRecord): Promise<void> {
    const { store, blobs } = this.options;
    const token = record.leaseToken!;
    const controller = new AbortController(); this.controllers.set(record.id, controller);
    const { signal } = controller;
    // An old worker never writes the replacement worker's blob, even if it
    // finishes after its lease expires or cancellation has been committed.
    const ref = `renders/${record.id}/attempt-${record.attempt}-${token}`;
    const timer = setTimeout(() => controller.abort(new RenderResourceError('RENDER_TIMEOUT', 504, 'render exceeded its execution budget')), this.timeoutMs);
    let heartbeatPending = false;
    const heartbeat = setInterval(() => {
      if (heartbeatPending || signal.aborted) return;
      heartbeatPending = true;
      void store.heartbeatRender(record.id, token, this.leaseMs).then((ok) => {
        if (!ok) controller.abort(new RenderResourceError('LEASE_LOST', 409, 'render lease no longer belongs to this worker'));
      }).catch((error) => controller.abort(error)).finally(() => { heartbeatPending = false; });
    }, Math.max(10, Math.floor(this.leaseMs / 3)));
    let abortListener!: () => void;
    const aborted = new Promise<never>((_, reject) => {
      abortListener = () => reject(signal.reason);
      signal.addEventListener('abort', abortListener, { once: true });
    });
    const work = async (): Promise<void> => {
      const output = await this.options.execute(record, signal);
      signal.throwIfAborted();
      if (output.bytes.byteLength > (this.options.maxOutputBytes ?? 32 * 1024 * 1024)) {
        throw new RenderResourceError('OUTPUT_TOO_LARGE', 413, 'render output exceeds the retained-byte limit');
      }
      const sha256 = sha256Hex(output.bytes);
      let identity: RenderIdentity | null = null;
      if (output.evidence) {
        const { id, ...body } = output.evidence;
        if (body.outputSha256 !== sha256 || id !== evidenceHash(body)) {
          throw new RenderResourceError('RENDER_EVIDENCE_MISMATCH', 500, 'execution evidence does not identify these output bytes');
        }
        try { identity = renderIdentity(record.request, output.evidence); }
        catch { throw new RenderResourceError('RENDER_EVIDENCE_MISMATCH', 500, 'execution evidence describes a different tool or format'); }
      }
      if (record.request.lock) {
        const differences = lockDifferences(record.request.lock, output.evidence);
        if (differences.length) throw new RenderResourceError('DEPENDENCIES_CHANGED', 409, lockRefusal(record.request.lock, differences));
      }
      if (record.request.verification) {
        let verification;
        try { verification = parseOutputVerification(record.request.verification); }
        catch { throw new OutputVerificationError(['unsupported-verification-request']); }
        const receipt = output.evidence;
        if (!receipt || receipt.context.format !== record.request.format || receipt.tool.id !== record.request.toolId) {
          throw new OutputVerificationError(['execution-evidence-missing-or-mismatched']);
        }
        const problems = outputVerificationProblems(receipt.inspection, output.bytes, output.mime, verificationTarget({
          format: record.request.format, widthPx: receipt.context.widthPx, heightPx: receipt.context.heightPx,
        }, verification));
        if (problems.length) throw new OutputVerificationError(problems, receipt.inspection);
      }
      if (record.request.production) {
        const production = parseProductionRequest(record.request.production)!;
        if (!output.evidence || output.evidence.tool.id !== record.request.toolId || output.evidence.context.format !== record.request.format || production.contract.format !== record.request.format) throw new ProductionError(['execution-evidence-missing-or-mismatched']);
        await verifyProductionReport(output.evidence.production, output.bytes, production);
      }
      let mayHavePublished = false;
      try {
        await blobs.put(ref, output.bytes, output.mime);
        signal.throwIfAborted();
        // A lost SQL response may follow a committed settlement. In that
        // ambiguous case retain the bytes; deleting them could break a winner.
        mayHavePublished = true;
        mayHavePublished = await store.settleRender(record.id, token, { state: 'succeeded', output: {
          name: 'default', ref, mime: output.mime, size: output.bytes.byteLength,
          sha256, cacheKey: output.cacheKey,
          ...(output.evidence ? { evidence: output.evidence } : {}),
          ...(identity ? { identity } : {}),
          ...(output.partner ? { partner: {
            ...(output.partner.company ? { company: output.partner.company.id } : {}),
            ...(output.partner.programme ? { programme: output.partner.programme.id } : {}),
            ...(output.partner.company && output.partner.kit ? { kit: output.partner.kit.id, kitRevision: output.partner.kit.revision } : {}),
            ...(partnerLine(output.partner) ? { line: partnerLine(output.partner)! } : {}),
          } } : {}),
        } });
      } finally {
        // Runs even when a timed-out put eventually finishes. A failed cleanup
        // is observable; it must not turn successful publication into a retry.
        if (!mayHavePublished) await blobs.delete(ref).catch((error) => this.report(error));
      }
    };
    const physicalWork = work();
    try {
      await Promise.race([physicalWork, aborted]);
    } catch (error) {
      const e = error as { code?: unknown; status?: unknown; message?: unknown } | null;
      const code = typeof e?.code === 'string' ? e.code : 'RENDER_FAILED';
      const status = typeof e?.status === 'number' ? e.status : 500;
      const transient = status === 408 || status === 429 || (status >= 500 && status !== 501);
      const retryAfterMs = transient ? Math.min(30_000, (this.options.retryDelayMs ?? 1_000) * 2 ** (record.attempt - 1)) : undefined;
      await store.settleRender(record.id, token, {
        state: 'failed',
        error: { code, message: typeof e?.message === 'string' ? withoutServerPaths(e.message).slice(0, 500) : 'render failed',
          ...(error instanceof OutputVerificationError && error.inspection ? { inspection: error.inspection } : {}),
          ...(error instanceof ProductionError && error.production ? { production: error.production, ...(error.attempts ? { productionAttempts: error.attempts } : {}) } : {}) },
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      });
      if (retryAfterMs !== undefined) this.wakeAfter(retryAfterMs);
    } finally {
      clearTimeout(timer); clearInterval(heartbeat);
      signal.removeEventListener('abort', abortListener);
      // Cancellation fences publication immediately, but capacity follows physical completion.
      await physicalWork.catch(() => {});
      this.controllers.delete(record.id);
      this.options.onSettled?.();
    }
  }
}
