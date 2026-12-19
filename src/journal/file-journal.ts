import { randomUUID } from 'node:crypto';
import { appendFile, copyFile, link, mkdir, open, readFile, readdir, stat, truncate, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { WorkflowError } from '../errors.js';
import {
  INTERVAL_REPLAY,
  JOURNAL_BACKUP,
  JOURNAL_FILE,
  JOURNAL_FORMAT,
  parseJournal,
  resumeReference,
  type GenerationLine,
  type JournalLine,
} from './format.js';
import { ResumeScheduler, type SchedulerSink } from './scheduler.js';
import type {
  BarrierCause,
  Journal,
  JournalCall,
  JournalDecision,
  JournalOpenInfo,
  JournalOutcome,
  JournalRunInfo,
  JournalRunSummary,
} from './types.js';
import { LineWriter } from './writer.js';

export interface FileJournalOptions {
  /** Parent directory: the journal of a run is <dir>/<runId>/journal.jsonl. */
  dir: string;
  runId: string;
  /** Resume this run: read its journal and reuse what D15 allows. The run keeps its id. */
  resume?: boolean;
  /** Allow a resume after an unconfirmed stop once the caller has checked its effects. */
  acknowledgeUnconfirmed?: boolean;
  /**
   * Resume as if an agent asked to be read-only never wrote. No harness can
   * guarantee it (hooks, extensions), so this is the caller's decision. The
   * journal keeps recording what is actually guaranteed.
   */
  trustReadOnly?: boolean;
  /**
   * fsync after each batch of lines (default). Turning it off keeps the
   * order of lines but not their durability after a system crash: for tests
   * and throwaway runs only.
   */
  sync?: boolean;
  /** Told of each D15 decision of a resume, at the instant it is taken. For tests and tracing. */
  observer?: FileJournalObserver;
}

/**
 * D15 decisions of a resume. `rank` indexes the saved calls available for
 * reuse; `callId` is the call of the current run that was served.
 */
export interface FileJournalObserver {
  hit?(info: { rank: number; key: string; callId: string }): void;
  barrier?(info: { rank: number; key: string; cause: BarrierCause }): void;
  removed?(info: { rank: number; key: string }): void;
}

/** Run ids become directory names. */
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

/**
 * Journal persisted in <dir>/<runId>/journal.jsonl (format dw-journal/1).
 *
 * A fresh run writes generation 0. A resume (same run id, as in Claude
 * Code) keeps a copy of the file in journal.jsonl.bak, drops a truncated
 * last line, appends a new generation and serves saved results under D15
 * (see ResumeScheduler). A lock file keeps two processes from writing the
 * same run.
 */
export class FileJournal implements Journal {
  readonly runId: string;
  readonly runDir: string;
  readonly path: string;
  readonly resume: boolean;
  private readonly sync: boolean;
  private readonly acknowledgeUnconfirmed: boolean;
  private readonly trustReadOnly: boolean;
  private readonly observer: FileJournalObserver | undefined;
  private writer: LineWriter | undefined;
  private scheduler: ResumeScheduler | undefined;
  private releaseLock: (() => Promise<void>) | undefined;
  private state: 'new' | 'opening' | 'open' | 'closed' = 'new';
  private generation = 0;
  private nextSeq = 0;
  private readonly started = new Map<string, { seq: number; key: string }>();
  private readonly racyWritten = new Set<string>();

  constructor(options: FileJournalOptions) {
    if (!RUN_ID.test(options.runId)) {
      throw new WorkflowError('INVALID_RUN_OPTIONS', `run id "${options.runId}" cannot name a journal directory (letters, digits, "_", "-", "."; 128 at most)`);
    }
    this.runId = options.runId;
    this.runDir = join(resolve(options.dir), options.runId);
    this.path = join(this.runDir, JOURNAL_FILE);
    this.resume = options.resume ?? false;
    this.sync = options.sync ?? true;
    this.acknowledgeUnconfirmed = options.acknowledgeUnconfirmed ?? false;
    this.trustReadOnly = options.trustReadOnly ?? false;
    this.observer = options.observer;
  }

  async open(run: JournalRunInfo): Promise<JournalOpenInfo> {
    if (this.state !== 'new') throw new WorkflowError('JOURNAL_IO', `the journal ${this.path} was already opened`);
    if (run.runId !== this.runId) {
      throw new WorkflowError('INVALID_RUN_OPTIONS', `the journal belongs to run "${this.runId}", not "${run.runId}"`);
    }
    this.state = 'opening';
    try {
      const info = this.resume ? await this.openResume(run) : await this.openFresh(run);
      this.state = 'open';
      return info;
    } catch (error) {
      this.state = 'closed';
      this.scheduler?.close();
      await this.writer?.close();
      await this.releaseLock?.().catch(() => undefined);
      throw journalError(error, `cannot open the journal ${this.path}`);
    }
  }

  async begin(call: JournalCall): Promise<JournalDecision> {
    if (this.state !== 'open' || !this.scheduler) return { kind: 'live' };
    return this.scheduler.decide(this.trusted(call));
  }

  private trusted<T extends { canWrite: boolean; content: JournalCall['content'] }>(call: T): T {
    return this.trustReadOnly && call.canWrite && call.content.permissions.mode === 'read-only' ? { ...call, canWrite: false } : call;
  }

  async start(call: JournalCall): Promise<void> {
    if (this.state !== 'open' || !this.writer) throw new WorkflowError('ABORTED', 'the run is over: the agent is not launched');
    const seq = this.nextSeq++;
    this.started.set(call.callId, { seq, key: call.identity.key });
    await this.writer.append({
      type: 'started',
      seq,
      callId: call.callId,
      key: call.identity.key,
      path: call.path,
      slot: call.slot,
      contentHash: call.identity.contentHash,
      occurrence: call.identity.occurrence,
      canWrite: call.canWrite,
      label: call.label,
      ...(call.phase === undefined ? {} : { phase: call.phase }),
      ...(call.worktreePath === undefined ? {} : { worktreePath: call.worktreePath }),
      content: call.content,
    } satisfies JournalLine);
  }

  async record(call: JournalCall, outcome: JournalOutcome): Promise<void> {
    const started = this.started.get(call.callId);
    // Never launched (budget, worktree, abort before the slot), or the run is over.
    if (!started || this.state !== 'open' || !this.writer) return;
    this.started.delete(call.callId);
    // Cancelled in flight: no result, so a resume sees it as unfinished.
    if (outcome.interrupted) return;
    await this.writer.append({
      type: 'result',
      seq: started.seq,
      key: started.key,
      status: outcome.status,
      value: outcome.value ?? null,
      usage: outcome.usage,
      attempts: outcome.attempts,
      ...(outcome.permissionGaps === undefined ? {} : { permissionGaps: outcome.permissionGaps }),
      ...(outcome.error === undefined ? {} : { error: outcome.error }),
      ...(outcome.harnessSession === undefined ? {} : { harnessSession: outcome.harnessSession }),
    } satisfies JournalLine);
  }

  racy(path: string): void {
    if (this.state !== 'open' || this.racyWritten.has(path)) return;
    this.racyWritten.add(path);
    this.scheduler?.noteRacy(path);
    this.write({ type: 'racy', path });
  }

  async end(summary: JournalRunSummary): Promise<void> {
    if (this.state === 'closed') return;
    this.state = 'closed';
    this.scheduler?.close();
    try {
      await this.writer?.append({
        type: 'end',
        status: summary.status,
        ...(summary.error === undefined ? {} : { error: summary.error }),
        ...(summary.durationMs === undefined ? {} : { durationMs: summary.durationMs }),
        racyScopes: summary.racyScopes,
        ...(summary.unconfirmed === undefined ? {} : { unconfirmed: summary.unconfirmed }),
        ...(summary.childScripts === undefined ? {} : { childScripts: summary.childScripts }),
        ...(summary.contextKey === undefined ? {} : { contextKey: summary.contextKey }),
      } satisfies JournalLine);
    } catch (error) {
      throw journalError(error, `cannot close the journal ${this.path}`);
    } finally {
      try {
        await this.writer?.close();
      } finally {
        await this.releaseLock?.();
      }
    }
  }

  private async openFresh(run: JournalRunInfo): Promise<JournalOpenInfo> {
    await mkdir(this.runDir, { recursive: true, mode: 0o700 });
    this.releaseLock = await acquireLock(this.runDir, this.runId);
    let handle;
    try {
      handle = await open(this.path, 'wx', 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new WorkflowError('INVALID_RUN_OPTIONS', `a journal already exists for run "${this.runId}" (${this.path}): resume it with resumeFrom`);
      }
      throw error;
    }
    await syncDirectory(this.runDir);
    this.writer = new LineWriter(handle, this.path, this.sync);
    this.generation = 0;
    await this.writer.append(this.header(run));
    return { path: this.path, generation: 0 };
  }

  private async openResume(run: JournalRunInfo): Promise<JournalOpenInfo> {
    try {
      await stat(this.path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new WorkflowError('JOURNAL_NOT_FOUND', `no journal for run "${this.runId}" at ${this.path}`);
      }
      throw error;
    }
    this.releaseLock = await acquireLock(this.runDir, this.runId);
    const state = parseJournal(await readFile(this.path), this.runId);
    const previous = state.generations.at(-1);
    if (previous !== undefined && previous.simulated !== run.simulated) {
      const messageKey = previous.simulated ? 'journal.modeMismatchResume' : 'journal.modeMismatchStart';
      const message = previous.simulated
        ? `Le mode demandé diffère de celui du run « ${this.runId} ». Pour continuer, reprends la simulation avec --simulate.`
        : `Le mode demandé diffère de celui du run « ${this.runId} ». Pour continuer, lance une nouvelle simulation avec dw run --simulate.`;
      throw new WorkflowError('JOURNAL_MODE_MISMATCH', message, { messageKey, params: { runId: this.runId } });
    }
    const crashedWriter = previous !== undefined && previous.status === undefined &&
      state.entries.some((call) => call.generation === previous.generation && call.canWrite && call.outcome === undefined);
    if (!this.acknowledgeUnconfirmed && (previous?.unconfirmed || crashedWriter)) {
      throw new WorkflowError('STOP_UNCONFIRMED', `run "${this.runId}" stopped without confirming writer effects; inspect its changes before resuming with --acknowledge-unconfirmed`);
    }
    // The file is only appended to, except for a truncated last line that
    // a crash left behind; keep the previous state before touching it.
    await copyFile(this.path, join(this.runDir, JOURNAL_BACKUP));
    if (state.validLength < state.size) await truncate(this.path, state.validLength);
    this.writer = new LineWriter(await open(this.path, 'a', 0o600), this.path, this.sync);
    this.generation = state.generations.length;
    if (this.generation === 0) {
      // The original run crashed before its header was on disk: nothing to reuse.
      await this.writer.append(this.header(run));
      return { path: this.path, generation: 0 };
    }
    // The previous generation's agents may have moved the context themselves
    // (a commit): compare with the state it left behind when it recorded it.
    const reference = previous === undefined ? undefined : resumeReference(previous);
    const contextChanged = run.contextKey !== undefined && run.contextKey !== reference;
    const entries = contextChanged ? [] : state.entries.map((call) => this.trusted(call));
    const discarded = contextChanged ? { reason: 'context-changed' as const, entries: state.entries.length } : undefined;
    const resumed = { fromGeneration: this.generation - 1, entries: entries.length, ...(discarded === undefined ? {} : { discarded }) };
    const ranChildren = entries.some((call) => /(?:^|[/.])wf\d+(?:$|[/.])/.test(call.path));
    let samePlan = run.planKey !== undefined && run.planKey === previous?.planKey &&
      run.scriptHash === previous.scriptHash && run.contextKey === reference &&
      !previous.unconfirmed;
    if (samePlan) {
      // Previous versions only recorded the parent script hash.
      const scripts = previous?.childScripts;
      samePlan = scripts === undefined ? !ranChildren :
        scripts.length === 0 || await run.verifyChildScripts?.(scripts) === true;
    }
    this.scheduler = new ResumeScheduler(entries, state.racyScopes, this.sink(), run.probe, samePlan);
    await this.writer.append(this.header(run, {
      generation: resumed.fromGeneration,
      entries: resumed.entries,
      ...(discarded === undefined ? {} : { discarded }),
    }));
    return { path: this.path, generation: this.generation, resumed };
  }

  private header(run: JournalRunInfo, resumeOf?: GenerationLine['resumeOf']): GenerationLine {
    return {
      type: 'generation',
      format: JOURNAL_FORMAT,
      runId: this.runId,
      ...(run.executionId === undefined ? {} : { executionId: run.executionId }),
      ...(run.simulated === undefined ? {} : { simulated: run.simulated }),
      generation: this.generation,
      workflow: run.workflow,
      scriptHash: run.scriptHash,
      replayPolicy: INTERVAL_REPLAY,
      ...(run.contextKey === undefined ? {} : { contextKey: run.contextKey }),
      ...(run.planKey === undefined ? {} : { planKey: run.planKey }),
      ...(resumeOf === undefined ? {} : { resumeOf }),
    };
  }

  private sink(): SchedulerSink {
    const notify = (fn: () => void) => {
      try {
        fn();
      } catch {
        // an observer must not change the run
      }
    };
    return {
      hit: (rank, saved, call) => {
        this.write({ type: 'hit', rank, key: saved.key, callId: call.callId });
        notify(() => this.observer?.hit?.({ rank, key: saved.key, callId: call.callId }));
      },
      barrier: (rank, saved, cause) => {
        this.write({ type: 'barrier', rank, key: saved.key, reason: cause.reason, slot: cause.slot, label: cause.label });
        notify(() => this.observer?.barrier?.({ rank, key: saved.key, cause }));
      },
      removed: (rank, saved) => {
        this.write({ type: 'removed', rank, key: saved.key });
        notify(() => this.observer?.removed?.({ rank, key: saved.key }));
      },
    };
  }

  /**
   * Lines that need not be on disk before the run goes on. A failure poisons
   * the writer, so the next start() fails and no agent launches unrecorded.
   */
  private write(line: JournalLine): void {
    if (this.state !== 'open' || !this.writer) return;
    this.writer.append(line).catch(() => undefined);
  }
}

/**
 * Each acquisition publishes a new numbered record with an atomic link.
 * Records stay in place when released or abandoned: a contender that just
 * read an old owner can never unlink the lock of a newer owner.
 */
async function acquireLock(runDir: string, runId: string): Promise<() => Promise<void>> {
  const legacy = await readIfExists(join(runDir, 'lock'));
  if (legacy !== undefined) {
    const { pid } = JSON.parse(legacy) as { pid?: unknown };
    if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) {
      throw new WorkflowError('JOURNAL_IO', `invalid legacy lock for run "${runId}"`);
    }
    if (isAlive(pid)) throw new WorkflowError('JOURNAL_LOCKED', `run "${runId}" is in use by process ${pid}`);
  }

  const lockDir = join(runDir, 'locks');
  await mkdir(lockDir, { recursive: true, mode: 0o700 });
  const latest = (await readdir(lockDir)).reduce(
    (max, name) => (/^(0|[1-9]\d*)$/.test(name) ? Math.max(max, Number(name)) : max),
    -1,
  );
  if (!Number.isSafeInteger(latest + 1)) throw new WorkflowError('JOURNAL_IO', `invalid lock number for run "${runId}"`);
  if (latest >= 0) {
    const state = await readFile(join(lockDir, String(latest)), 'utf8');
    const owner = Number(state);
    if (!/^[1-9]\d*\n?$/.test(state) || !Number.isSafeInteger(owner)) {
      throw new WorkflowError('JOURNAL_IO', `invalid lock for run "${runId}"`);
    }
    if (!state.endsWith('\n') && isAlive(owner)) {
      throw new WorkflowError('JOURNAL_LOCKED', `run "${runId}" is in use by process ${owner}`);
    }
  }

  const lockPath = join(lockDir, String(latest + 1));
  const temp = join(lockDir, `pending-${randomUUID()}`);
  await writeFile(temp, String(process.pid), { flag: 'wx', mode: 0o600 });
  try {
    await link(temp, lockPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    throw new WorkflowError('JOURNAL_LOCKED', `another process took the lock of run "${runId}"`);
  } finally {
    await unlink(temp).catch(() => undefined);
  }
  // Appending one byte releases this record without making its number available again.
  return async () => {
    try {
      await appendFile(lockPath, '\n');
    } catch (error) {
      throw journalError(error, `cannot release the lock of run "${runId}"`);
    }
  };
}

async function readIfExists(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Makes the new directory entry durable. Best effort: not every platform syncs directories. */
async function syncDirectory(dir: string): Promise<void> {
  try {
    const handle = await open(dir, 'r');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // ignored
  }
}

function journalError(error: unknown, context: string): WorkflowError {
  if (error instanceof WorkflowError) return error;
  return new WorkflowError('JOURNAL_IO', `${context}: ${(error as Error)?.message ?? String(error)}`, { cause: error });
}
