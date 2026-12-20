import { randomUUID } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { serialize } from 'node:v8';
import { WorkflowError, errorInfo, resolveLanguage, type ScriptIssue } from './errors.js';
import { DEFAULT_LANGUAGE, currentLocale, localizeDescriptor, withLocale, type Language } from './i18n.js';
import type { RunEventListener, RunStatus } from './events/types.js';
import { createAuthorizer, validatePermissionsConfig, type PermissionsConfig } from './executor/authorization.js';
import { FakeExecutor } from './executor/fake.js';
import { ExecutorRegistry } from './executor/registry.js';
import type { Executor, Usage } from './executor/types.js';
import { FileJournal } from './journal/file-journal.js';
import { NoReuseJournal } from './journal/no-reuse.js';
import type { Journal, JournalFailure, JournalOpenInfo, JournalScriptDependency } from './journal/types.js';
import {
  DEFAULT_MAX_AGENTS,
  RunContext,
  defaultConcurrency,
  type AgentRecord,
  type RunIssue,
  type RunSettings,
  type WorkflowSource,
} from './runtime/context.js';
import { canonicalJson, sha256 } from './runtime/hash.js';
import { Scope } from './runtime/scope.js';
import { executeWorkflow, ScriptRuntimeError } from './runtime/workflow.js';
import { gitHead } from './runtime/worktree.js';
import { loadScript, loadScriptFile, type LoadedScript } from './script/load.js';
import type { RunTraceHooks } from './telemetry/run-trace.js';

/** As in Claude Code: a run has no time limit, an agent that falls silent is restarted (stallMs). */
export const DEFAULT_STALL_MS = 20 * 60 * 1000;
const DEFAULT_CLEANUP_TIMEOUT_MS = 15 * 1000;
const MAX_TIMER_MS = 2_147_483_647;

export interface RunWorkflowOptions {
  locale?: Language;
  /** Script source. Exactly one of `script` and `scriptPath`. */
  script?: string;
  scriptPath?: string;
  /** Value of the `args` global, copied into the script realm. */
  args?: unknown;
  executors?: Executor[] | ExecutorRegistry;
  /** Uses only the built-in fake executor, with no profile, tools or worktrees. */
  simulate?: boolean;
  /** Executor of agents without `dw.executor`. Defaults to the only registered executor. */
  defaultExecutor?: string;
  /** Allowed executors and models (D5). Without it, everything registered is allowed. */
  permissionsConfig?: PermissionsConfig;
  /** Concurrent agents. Default: clamp(cpus - 2, 2, 16). */
  concurrency?: number;
  /** Agents per run, child workflows included. Default: 1000. */
  maxAgents?: number;
  /** Output-token ceiling, exposed as budget.total. Default: null (no ceiling). Cached results cost nothing. */
  budget?: number | null;
  /**
   * Journal of the run. Default: a FileJournal when `journalDir` is set,
   * otherwise a NoReuseJournal (in memory, nothing reused). Not with
   * `journalDir` or `resumeFrom`.
   */
  journal?: Journal;
  /** Persists the run in <journalDir>/<runId>/journal.jsonl (format dw-journal/1). */
  journalDir?: string;
  /**
   * Resumes this run from its journal in `journalDir` (D15): saved results
   * are reused where it is safe, the rest runs live. The run keeps its id,
   * as in Claude Code, and the journal gets a new generation.
   */
  resumeFrom?: string;
  /** Allows a resume after inspecting the effects of an unconfirmed stop. */
  acknowledgeUnconfirmed?: boolean;
  /** On resume, keeps the results of agents that asked to be read-only even though no harness guarantees it. */
  trustReadOnly?: boolean;
  /** Optional non-secret version of the input snapshot or the harness profile for cache invalidation. */
  resumeContext?: string;
  onEvent?: RunEventListener;
  /**
   * Builds the run's trace (D25): gets every event, before onEvent, and each
   * agent attempt. A failing hook never changes the run.
   */
  trace?: RunTraceHooks;
  signal?: AbortSignal;
  /** Maximum script execution time before cancellation is requested. Default: none. */
  timeoutMs?: number;
  /**
   * How long an agent may produce nothing, outside its own tool calls and
   * usage-limit waits, before its attempt is restarted. agent({stallMs})
   * overrides it. Default: 20 minutes.
   */
  stallMs?: number;
  /** Grace period to confirm all agents stopped. Default: 15 seconds. */
  cleanupTimeoutMs?: number;
  /** Working directory of the agents (and repository for worktrees). Default: process.cwd(). */
  cwd?: string;
  /** Optional boundary check for clients that need to transport the final value. Throws on unsupported values. */
  validateResult?: (result: unknown) => void;
  /** Executor ids a literal `dw.executor` may name. Checked before the run starts when given. */
  knownExecutors?: readonly string[];
  /** Workflows that workflow(name) can run. */
  workflows?: Record<string, WorkflowSource>;
  runId?: string;
}

export interface RunResult {
  runId: string;
  simulated?: true;
  /** Identifies this execution of the run, including a single resume. */
  executionId: string;
  result: unknown;
  usage: Usage;
  logs: string[];
  agents: AgentRecord[];
  issues: RunIssue[];
  /** Scopes whose call order depended on response times. */
  racyScopes: string[];
  /** Persisted journal of the run (FileJournal): file, generation, reuse. */
  journal?: JournalOpenInfo;
}

/** The run started and did not complete. Carries what happened until then. */
export class RunFailedError extends WorkflowError {
  readonly runId: string;
  readonly executionId: string;
  readonly simulated?: true;
  readonly status: Exclude<RunStatus, 'completed'>;
  readonly usage: Usage;
  readonly logs: string[];
  readonly agents: AgentRecord[];
  readonly issues: RunIssue[];
  readonly racyScopes: string[];
  readonly scriptStack: string | undefined;
  readonly scriptIssue?: ScriptIssue;

  constructor(run: RunContext, status: Exclude<RunStatus, 'completed'>, cause: unknown) {
    const info = errorInfo(cause);
    const code = cause instanceof WorkflowError ? cause.code : 'SCRIPT_ERROR';
    super(status === 'aborted' ? 'ABORTED' : code, status === 'aborted' ? 'run aborted' : info.message, {
      name: 'RunFailedError',
      cause,
      ...(status === 'aborted' || info.messageKey === undefined ? {} : { messageKey: info.messageKey }),
      ...(status === 'aborted' || info.params === undefined ? {} : { params: info.params }),
      origin: status === 'aborted' ? 'runtime' : info.origin ?? 'runtime',
      locale: info.locale ?? currentLocale(),
    });
    this.runId = run.runId;
    this.executionId = run.events.executionId;
    if (run.simulated) this.simulated = true;
    this.status = status;
    this.usage = { ...run.usage };
    this.logs = [...run.logs];
    this.agents = run.agents.map((agent) => ({ ...agent }));
    this.issues = localizeIssues(run.issues, run.locale);
    this.racyScopes = [...run.racyScopes];
    const stack = (cause as { scriptStack?: unknown } | null)?.scriptStack;
    this.scriptStack = typeof stack === 'string' ? stack : undefined;
    if (cause instanceof ScriptRuntimeError) this.scriptIssue = cause.issue;
  }
}

/**
 * Loads, checks and runs a workflow script. Rejects with ScriptLoadError
 * before anything runs when the script is refused, with WorkflowError
 * (INVALID_RUN_OPTIONS) for bad options, and with RunFailedError when the
 * run started and failed or was aborted.
 */
export async function runWorkflow(options: RunWorkflowOptions): Promise<RunResult> {
  const locale = options.locale === undefined ? DEFAULT_LANGUAGE : resolveLanguage(options.locale);
  return withLocale(locale, () => runWorkflowLocalized(options, locale));
}

async function runWorkflowLocalized(options: RunWorkflowOptions, locale: Language): Promise<RunResult> {
  const settings = resolveSettings(options, locale);
  const timeoutMs = options.timeoutMs === undefined ? undefined : resolveTimeout(options.timeoutMs, 0, 'timeoutMs');
  const cleanupTimeoutMs = resolveTimeout(options.cleanupTimeoutMs, DEFAULT_CLEANUP_TIMEOUT_MS, 'cleanupTimeoutMs');
  const script = await loadFromOptions(options, locale);
  const context = await resolveJournalContext(settings, options.resumeContext);
  const contextKey = context?.key;
  if (context?.revision !== undefined) settings.worktreeRevision = context.revision;
  const args = toHostArgs(options.args);
  const planKey = contextKey === undefined ? undefined : fingerprintPlan(settings, args);
  const run = new RunContext(settings);
  const { trace } = options;
  if (trace) run.events.on((event) => trace.onEvent(event));
  if (options.onEvent) run.events.on(options.onEvent);

  // Takes the journal lock and reads what a resume can reuse. A refusal
  // (journal missing, locked, unreadable) rejects before anything runs.
  const journal = await settings.journal.open?.({
    runId: run.runId,
    executionId: run.events.executionId,
    workflow: script.meta.name,
    scriptHash: sha256(script.source),
    probe: run.probe,
    ...(run.simulated ? { simulated: true } : {}),
    ...(contextKey === undefined ? {} : { contextKey }),
    ...(planKey === undefined ? {} : { planKey }),
    verifyChildScripts,
  });

  const startedAt = Date.now();
  run.events.emit({
    type: 'run.start',
    locale,
    meta: script.meta,
    concurrency: settings.concurrency,
    maxAgents: settings.maxAgents,
    budget: settings.budget,
    ...(run.simulated ? { simulated: true } : {}),
    ...(settings.defaultExecutor === undefined ? {} : { defaultExecutor: settings.defaultExecutor }),
    ...(journal === undefined ? {} : { journal }),
  });

  let abortedByCaller = false;
  let outcome: { status: 'completed'; result: unknown } | { status: Exclude<RunStatus, 'completed'>; cause: unknown };
  const deadline = new AbortController();
  const timeoutError = new WorkflowError('RUN_TIMEOUT', `workflow execution exceeded ${timeoutMs} ms`);
  const timer = timeoutMs === undefined ? undefined : setTimeout(() => deadline.abort(timeoutError), timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline.signal]) : deadline.signal;
  try {
    const result = await untilAborted(
      () => Promise.race([executeWorkflow(run, script, args, new Scope(''), false), run.fatal]),
      signal,
      () => {
        abortedByCaller = signal.reason !== timeoutError;
        run.abort(signal.reason);
        return abortedByCaller ? new WorkflowError('ABORTED', 'run aborted') : timeoutError;
      },
    );
    // The journal may have failed while the last results came back.
    if (run.failure !== undefined) throw run.failure;
    options.validateResult?.(result);
    outcome = { status: 'completed', result };
  } catch (error) {
    outcome = { status: abortedByCaller ? 'aborted' : 'failed', cause: run.failure ?? error };
  } finally {
    clearTimeout(timer);
  }

  run.finish();
  if (!await run.waitForIdle(cleanupTimeoutMs)) {
    run.noteUnconfirmedStop(
      `agent cleanup did not finish within ${cleanupTimeoutMs} ms`,
      run.agents.some((agent) => agent.status === 'running' && agent.canWrite),
    );
  }
  if (run.unconfirmedStop) outcome = { status: 'failed', cause: run.unconfirmedStop };
  // Agents may have moved the context (a commit): the next resume compares with this state.
  const endContextKey = contextKey === undefined ? undefined : (await resolveJournalContext(settings, options.resumeContext))?.key;
  try {
    await run.journal.end({
      runId: run.runId,
      status: outcome.status,
      ...(outcome.status === 'failed' ? { error: describeCause(outcome.cause) } : {}),
      durationMs: Date.now() - startedAt,
      racyScopes: [...run.racyScopes],
      ...(run.unconfirmedEffects ? { unconfirmed: true } : {}),
      ...(run.childScripts === undefined ? {} : { childScripts: [...run.childScripts.values()] }),
      ...(endContextKey === undefined ? {} : { contextKey: endContextKey }),
    });
  } catch (error) {
    if (outcome.status === 'completed') outcome = { status: 'failed', cause: error };
  }

  run.events.emit({
    type: 'run.end',
    status: outcome.status,
    ...(run.simulated ? { simulated: true } : {}),
    usage: { ...run.usage },
    agentCount: run.agentCount,
    durationMs: Date.now() - startedAt,
    ...(outcome.status === 'completed' ? {} : { error: localizeDescriptor({ ...errorInfo(outcome.cause), code: errorInfo(outcome.cause).code ?? 'SCRIPT_ERROR' }, locale) }),
  });
  if (outcome.status !== 'completed') throw new RunFailedError(run, outcome.status, outcome.cause);
  return {
    runId: run.runId,
    executionId: run.events.executionId,
    ...(run.simulated ? { simulated: true } : {}),
    result: outcome.result,
    usage: { ...run.usage },
    logs: [...run.logs],
    agents: [...run.agents],
    issues: localizeIssues(run.issues, locale),
    racyScopes: [...run.racyScopes],
    ...(journal === undefined ? {} : { journal }),
  };
}

const MAX_FAILURE_TEXT = 4000;

function localizeIssues(issues: readonly RunIssue[], locale: Language): RunIssue[] {
  return issues.map((issue) => ({
    ...issue,
    error: localizeDescriptor(issue.error, locale, issue.error.origin ?? 'script'),
  }));
}

/** What the journal keeps of a failure: enough for a history to explain the run without its events. */
function describeCause(cause: unknown): JournalFailure {
  const info = cause instanceof ScriptRuntimeError ? cause.issue : errorInfo(cause);
  const line = cause instanceof ScriptRuntimeError ? cause.issue.line : undefined;
  const localized = localizeDescriptor({
    ...(info.code === undefined ? { code: 'SCRIPT_ERROR' } : { code: info.code }),
    message: info.message,
    ...(info.localizedMessage === undefined ? {} : { localizedMessage: info.localizedMessage }),
    ...(info.messageKey === undefined ? {} : { messageKey: info.messageKey }),
    ...(info.params === undefined ? {} : { params: info.params }),
    ...(info.origin === undefined ? {} : { origin: info.origin }),
    ...(info.locale === undefined ? {} : { locale: info.locale }),
  }, currentLocale(), info.origin ?? 'runtime');
  return {
    ...localized,
    message: info.message.length <= MAX_FAILURE_TEXT ? info.message : `${info.message.slice(0, MAX_FAILURE_TEXT)}...`,
    ...(line === undefined ? {} : { line }),
  };
}

function resolveSettings(options: RunWorkflowOptions, locale: Language): RunSettings {
  const invalid = (message: string) => new WorkflowError('INVALID_RUN_OPTIONS', message);
  if ((options.script === undefined) === (options.scriptPath === undefined)) {
    throw invalid('pass exactly one of script and scriptPath');
  }
  const simulated = options.simulate === true;
  const executors = simulated ? new ExecutorRegistry([new FakeExecutor({ protocolVersion: 'simulate/1' })])
    : options.executors instanceof ExecutorRegistry ? options.executors : new ExecutorRegistry(options.executors ?? []);

  let defaultExecutor = simulated ? 'fake' : options.defaultExecutor;
  if (defaultExecutor !== undefined && !executors.get(defaultExecutor)) {
    throw invalid(`defaultExecutor "${defaultExecutor}" is not a registered executor`);
  }
  if (defaultExecutor === undefined && executors.size === 1) defaultExecutor = executors.ids()[0];

  const concurrency = options.concurrency ?? defaultConcurrency();
  if (!Number.isInteger(concurrency) || concurrency < 1) throw invalid('concurrency must be a positive integer');
  const maxAgents = options.maxAgents ?? DEFAULT_MAX_AGENTS;
  if (!Number.isInteger(maxAgents) || maxAgents < 1) throw invalid('maxAgents must be a positive integer');
  const stallMs = resolveTimeout(options.stallMs, DEFAULT_STALL_MS, 'stallMs');
  const budget = options.budget ?? null;
  if (budget !== null && !(typeof budget === 'number' && Number.isFinite(budget) && budget > 0)) {
    throw invalid('budget must be a positive number of output tokens, or null');
  }
  const workflows = options.workflows ?? {};
  if (workflows === null || typeof workflows !== 'object') throw invalid('workflows must be an object');

  const { runId, journal } = resolveJournal(options);
  const permissionsConfig = simulated || options.permissionsConfig === undefined ? undefined : validatePermissionsConfig(options.permissionsConfig);
  return {
    runId,
    locale,
    executors,
    simulated,
    ...(defaultExecutor === undefined ? {} : { defaultExecutor }),
    authorizer: createAuthorizer(permissionsConfig),
    ...(permissionsConfig === undefined ? {} : { permissionsConfig }),
    journal,
    concurrency,
    maxAgents,
    budget,
    stallMs,
    cwd: resolve(options.cwd ?? process.cwd()),
    workflows,
    ...(options.knownExecutors === undefined ? {} : { knownExecutors: options.knownExecutors }),
    ...(options.trace === undefined ? {} : { trace: options.trace }),
  };
}

/**
 * Fingerprint of the execution context of a journaled run: canonical working
 * directory, its Git revision, the caller's resumeContext and the D5
 * configuration. Read when the run starts, and again when it ends.
 */
async function resolveJournalContext(settings: RunSettings, profile: string | undefined): Promise<{ key: string; revision?: string } | undefined> {
  if (profile !== undefined && (typeof profile !== 'string' || profile.length === 0)) {
    throw new WorkflowError('INVALID_RUN_OPTIONS', 'resumeContext must be a non-empty string');
  }
  if (!(settings.journal instanceof FileJournal)) return undefined;
  const cwd = await realpath(settings.cwd).catch(() => settings.cwd);
  const revision = await gitHead(cwd);
  const key = sha256(canonicalJson({
    cwd, revision, profile,
    ...(settings.simulated ? { simulated: true } : {}),
  }));
  return revision === undefined ? { key } : { key, revision };
}

function fingerprintPlan(settings: RunSettings, args: unknown): string | undefined {
  try {
    return sha256(serialize({
      args,
      budget: settings.budget,
      concurrency: settings.concurrency,
      maxAgents: settings.maxAgents,
      defaultExecutor: settings.defaultExecutor,
      permissionsConfig: settings.permissionsConfig,
      workflows: settings.workflows,
      engine: process.versions.v8,
    }).toString('base64'));
  } catch {
    // If the inputs cannot be compared reliably, the journal takes the conservative path.
    return undefined;
  }
}

async function verifyChildScripts(scripts: readonly JournalScriptDependency[]): Promise<boolean> {
  const signal = AbortSignal.timeout(4000);
  try {
    for (const { path, hash } of scripts) {
      if (sha256(await readFile(path, { encoding: 'utf8', signal })) !== hash) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Run id and journal. A resume keeps the id of the run it resumes; a
 * journal bound to a run id (FileJournal) imposes it.
 */
function resolveJournal(options: RunWorkflowOptions): { runId: string; journal: Journal } {
  const invalid = (message: string) => new WorkflowError('INVALID_RUN_OPTIONS', message);
  const { journalDir, resumeFrom } = options;
  if (journalDir !== undefined && (typeof journalDir !== 'string' || journalDir === '')) throw invalid('journalDir must be a non-empty path');
  if (resumeFrom !== undefined) {
    if (typeof resumeFrom !== 'string' || resumeFrom === '') throw invalid('resumeFrom must be a run id');
    if (journalDir === undefined) throw invalid('resumeFrom needs journalDir, the directory that holds the journal of the run');
    if (options.runId !== undefined && options.runId !== resumeFrom) {
      throw invalid(`runId "${options.runId}" differs from resumeFrom "${resumeFrom}": a resumed run keeps its id`);
    }
  }
  if (options.journal !== undefined && (journalDir !== undefined || resumeFrom !== undefined)) {
    throw invalid('pass either journal, or journalDir (and resumeFrom), not both');
  }
  if (options.acknowledgeUnconfirmed !== undefined && (typeof options.acknowledgeUnconfirmed !== 'boolean' || resumeFrom === undefined)) {
    throw invalid('acknowledgeUnconfirmed requires resumeFrom and must be a boolean');
  }
  if (options.trustReadOnly !== undefined && (typeof options.trustReadOnly !== 'boolean' || resumeFrom === undefined)) {
    throw invalid('trustReadOnly requires resumeFrom and must be a boolean');
  }

  if (journalDir !== undefined) {
    const runId = resumeFrom ?? options.runId ?? newRunId();
    return {
      runId,
      journal: new FileJournal({
        dir: journalDir,
        runId,
        resume: resumeFrom !== undefined,
        ...(options.acknowledgeUnconfirmed === undefined ? {} : { acknowledgeUnconfirmed: options.acknowledgeUnconfirmed }),
        ...(options.trustReadOnly === undefined ? {} : { trustReadOnly: options.trustReadOnly }),
      }),
    };
  }
  const journal: Journal = options.journal ?? new NoReuseJournal();
  if (journal.runId !== undefined && options.runId !== undefined && journal.runId !== options.runId) {
    throw invalid(`runId "${options.runId}" differs from the journal's run id "${journal.runId}"`);
  }
  return { runId: journal.runId ?? options.runId ?? newRunId(), journal };
}

/** Same shape as Claude Code: "wf_" and 12 characters. */
function newRunId(): string {
  return `wf_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
}

async function loadFromOptions(options: RunWorkflowOptions, locale: Language): Promise<LoadedScript> {
  const known = options.knownExecutors === undefined ? {} : { knownExecutors: options.knownExecutors };
  if (options.script !== undefined) return loadScript(options.script, { ...known, filename: 'inline-workflow.js', locale });
  return loadScriptFile(options.scriptPath as string, { ...known, locale });
}

/** args are copied once on the host so that later mutations by the caller do not leak in. */
function toHostArgs(args: unknown): unknown {
  return args === undefined ? undefined : structuredCloneOrSelf(args);
}

function structuredCloneOrSelf(value: unknown): unknown {
  try {
    return structuredClone(value);
  } catch {
    return value;
  }
}

function resolveTimeout(value: number | undefined, defaultMs: number, option: string): number {
  const ms = value === undefined ? defaultMs : value;
  if (!Number.isInteger(ms) || ms < 1 || ms > MAX_TIMER_MS) {
    throw new WorkflowError('INVALID_RUN_OPTIONS', `${option} must be an integer from 1 to ${MAX_TIMER_MS}`);
  }
  return ms;
}

function untilAborted<T>(start: () => Promise<T>, signal: AbortSignal, onAbort: () => WorkflowError): Promise<T> {
  return new Promise<T>((resolvePromise, reject) => {
    let settled = false;
    const abort = () => {
      if (settled) return;
      settled = true;
      reject(onAbort());
    };
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener('abort', abort, { once: true });
    start().then(
      (value) => {
        signal.removeEventListener('abort', abort);
        if (settled) return;
        settled = true;
        resolvePromise(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', abort);
        if (settled) return;
        settled = true;
        reject(error);
      },
    );
  });
}
