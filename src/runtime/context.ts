import { cpus } from 'node:os';
import { AgentCapError, BudgetExceededError, WorkflowError, type ErrorInfo } from '../errors.js';
import type { Language, MessageOrigin } from '../i18n.js';
import { RunEventEmitter } from '../events/emitter.js';
import type { HarnessInfo, WorktreeOutcome } from '../events/types.js';
import type { Authorizer, PermissionsConfig } from '../executor/authorization.js';
import type { ExecutorRegistry } from '../executor/registry.js';
import { emptyUsage, type Usage } from '../executor/types.js';
import type { JournalEntryRef, Journal, JournalRunProbe, JournalScriptDependency, RerunInfo } from '../journal/types.js';
import type { RunTraceHooks } from '../telemetry/run-trace.js';
import { ScopeTracker, type Scope } from './scope.js';
import { Semaphore } from './semaphore.js';
import { WorktreeManager } from './worktree.js';

/** Claude Code caps: 1000 agents per run, 4096 items per parallel() or pipeline() call. */
export const DEFAULT_MAX_AGENTS = 1000;
export const MAX_ITEMS_PER_CALL = 4096;

/** Claude Code's local agent concurrency: clamp(cpus - 2, 2, 16). */
export function defaultConcurrency(cpuCount: number = cpus().length): number {
  return Math.min(16, Math.max(2, cpuCount - 2));
}

/** A named workflow that workflow(name) can run. */
export interface WorkflowSource {
  script?: string;
  scriptPath?: string;
}

export type AgentRecordStatus = 'running' | 'ok' | 'skipped' | 'error' | 'cached';

/** An item failed while parallel() or pipeline() kept the run going. */
export interface RunIssue {
  combinator: 'parallel' | 'pipeline';
  index: number;
  path: string;
  error: ErrorInfo;
}

/** One agent() call of the run, as reported in the run result. */
export interface AgentRecord {
  callId: string;
  seq: number;
  path: string;
  index: number;
  slot: string;
  label: string;
  phase?: string;
  executor: string;
  requestedExecutor?: string;
  model?: string;
  status: AgentRecordStatus;
  canWrite: boolean;
  attempts: number;
  usage: Usage;
  durationMs: number;
  error?: ErrorInfo;
  worktree?: WorktreeOutcome;
  /** Model actually used and harness session of the last attempt, when the executor said. */
  harness?: HarnessInfo;
  /** Resumed run, cached call: the saved call whose result was served. */
  source?: JournalEntryRef;
  /** Resumed run, live call: why it ran again. */
  rerun?: RerunInfo;
}

/** Per-script state: the root run and each child workflow have their own. */
export interface WorkflowInstance {
  readonly name: string;
  readonly rootScope: Scope;
  readonly isChild: boolean;
  /** Directory against which a relative { scriptPath } is resolved. */
  readonly baseDir: string;
  currentPhase?: string;
}

export interface RunSettings {
  runId: string;
  locale: Language;
  executors: ExecutorRegistry;
  simulated: boolean;
  defaultExecutor?: string;
  authorizer: Authorizer;
  permissionsConfig?: PermissionsConfig;
  journal: Journal;
  concurrency: number;
  maxAgents: number;
  budget: number | null;
  /** Default silence before an agent attempt is restarted (agent({stallMs}) overrides it). */
  stallMs: number;
  cwd: string;
  worktreeRevision?: string;
  workflows: Record<string, WorkflowSource>;
  /** Executor ids a literal dw.executor may name in a child workflow. */
  knownExecutors?: readonly string[];
  /** Receives the run's events and attempts to build its trace (D25). */
  trace?: RunTraceHooks;
}

/**
 * State shared by a run and its child workflows: caps, agent counter,
 * budget, concurrency, events, journal and abort signal.
 */
export class RunContext {
  readonly runId: string;
  readonly locale: Language;
  readonly events: RunEventEmitter;
  readonly executors: ExecutorRegistry;
  readonly simulated: boolean;
  readonly defaultExecutor: string | undefined;
  readonly authorizer: Authorizer;
  readonly journal: Journal;
  readonly semaphore: Semaphore;
  readonly worktrees: WorktreeManager;
  readonly scopes = new ScopeTracker();
  readonly maxAgents: number;
  readonly budgetTotal: number | null;
  readonly stallMs: number;
  readonly cwd: string;
  readonly workflows: Record<string, WorkflowSource>;
  readonly knownExecutors: readonly string[] | undefined;
  readonly trace: RunTraceHooks | undefined;

  agentCount = 0;
  /** Issue order of agent calls, cached and live. */
  callSeq = 0;
  /** Number of live agent calls finished so far: the "time" of the racy rule. */
  epoch = 0;
  readonly usage: Usage = emptyUsage();
  private reusedOutput = 0;
  readonly logs: string[] = [];
  readonly agents: AgentRecord[] = [];
  readonly issues: RunIssue[] = [];
  childScripts: Map<string, JournalScriptDependency> | undefined;
  readonly racyScopes = new Set<string>();

  private readonly controller = new AbortController();
  private finished = false;
  private busyCount = 0;
  private readonly idleListeners = new Set<() => void>();
  private fatalError: unknown;
  unconfirmedStop: WorkflowError | undefined;
  unconfirmedEffects = false;
  private rejectFatal: ((error: unknown) => void) | undefined;
  /** Rejects when the run cannot go on (journal I/O): see fail(). */
  readonly fatal: Promise<never>;

  constructor(settings: RunSettings) {
    this.runId = settings.runId;
    this.locale = settings.locale;
    this.events = new RunEventEmitter(settings.runId);
    this.executors = settings.executors;
    this.simulated = settings.simulated;
    this.defaultExecutor = settings.defaultExecutor;
    this.authorizer = settings.authorizer;
    this.journal = settings.journal;
    this.semaphore = new Semaphore(settings.concurrency);
    this.maxAgents = settings.maxAgents;
    this.budgetTotal = settings.budget;
    this.stallMs = settings.stallMs;
    this.cwd = settings.cwd;
    this.worktrees = new WorktreeManager(settings.worktreeRevision);
    this.workflows = settings.workflows;
    this.knownExecutors = settings.knownExecutors;
    this.trace = settings.trace;
    this.fatal = new Promise<never>((_, reject) => {
      this.rejectFatal = reject;
    });
    this.fatal.catch(() => undefined);
  }

  /**
   * The run cannot go on safely (for example the journal cannot record that
   * an agent starts): runWorkflow fails with this error and hooks stop
   * settling. The first error wins.
   */
  fail(error: unknown): void {
    if (this.fatalError !== undefined || this.finished) return;
    this.fatalError = error ?? new Error('run failed');
    this.rejectFatal?.(this.fatalError);
    this.abort(this.fatalError);
  }

  get failure(): unknown {
    return this.fatalError;
  }

  /** A scope's call order turned out to depend on timing. */
  markRacy(path: string): void {
    if (this.racyScopes.has(path)) return;
    this.racyScopes.add(path);
    try {
      this.journal.racy?.(path);
    } catch {
      // a journal that cannot note it still sees the list at end()
    }
  }

  /**
   * Host work that can lead to new agent() calls without any agent being in
   * flight in between: live agents, loading a child workflow. The journal's
   * quiescence rule (D15) only fires when none is pending.
   */
  enterBusy(): void {
    this.busyCount++;
  }

  leaveBusy(): void {
    this.busyCount--;
    if (this.busyCount > 0) return;
    for (const listener of [...this.idleListeners]) {
      try {
        listener();
      } catch {
        // a faulty listener must not break the run
      }
    }
  }

  /** Waits for live calls to clean up, up to the configured grace period. */
  waitForIdle(timeoutMs: number): Promise<boolean> {
    if (this.busyCount === 0) return Promise.resolve(true);
    return new Promise((resolve) => {
      const detach = this.probe.onIdle(() => {
        detach();
        clearTimeout(timeout);
        resolve(true);
      });
      const timeout = setTimeout(() => {
        detach();
        resolve(false);
      }, timeoutMs);
    });
  }

  noteUnconfirmedStop(message: string, canWrite: boolean, origin: MessageOrigin = 'runtime'): void {
    this.unconfirmedStop ??= new WorkflowError('STOP_UNCONFIRMED', message, { origin });
    this.unconfirmedEffects ||= canWrite;
    if (!this.stopped) this.fail(this.unconfirmedStop);
  }

  readonly probe: JournalRunProbe = {
    busy: () => this.busyCount > 0,
    onIdle: (listener) => {
      this.idleListeners.add(listener);
      return () => this.idleListeners.delete(listener);
    },
  };

  /** Aborted by the caller, or finished: hooks stop settling. */
  get stopped(): boolean {
    return this.finished || this.controller.signal.aborted;
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  abort(reason?: unknown): void {
    if (!this.controller.signal.aborted) this.controller.abort(reason);
  }

  /** Marks the run as over and cancels agents the script left running. */
  finish(): void {
    this.finished = true;
    this.abort(new Error('run finished'));
  }

  checkAgentCap(): void {
    if (this.agentCount >= this.maxAgents) throw new AgentCapError(this.maxAgents);
  }

  /** Admission threshold for new attempts, based on output spent in this execution. */
  checkBudget(): void {
    if (this.budgetTotal === null) return;
    const spent = this.usage.output;
    if (spent >= this.budgetTotal) throw new BudgetExceededError(spent, this.budgetTotal);
  }

  replayUsage(usage: Usage | undefined): void {
    if (usage && Number.isFinite(usage.output)) this.reusedOutput += usage.output;
  }

  /** Script-visible history includes reused results to replay the same budget decisions. */
  budgetSpent(): number {
    return this.usage.output + this.reusedOutput;
  }

  budgetRemaining(): number {
    return this.budgetTotal === null ? Number.POSITIVE_INFINITY : Math.max(0, this.budgetTotal - this.budgetSpent());
  }

  log(message: string, path: string): void {
    if (this.stopped) return;
    this.logs.push(message);
    this.events.emit({ type: 'log', message, path });
  }
}
