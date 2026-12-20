import { WorkflowError, errorInfo, type ErrorInfo } from '../errors.js';
import { currentLocale, localizeDescriptor, t, type MessageOrigin } from '../i18n.js';
import type { AgentCallRef, HarnessInfo, WorktreeOutcome } from '../events/types.js';
import { localizeGap, planCall } from '../executor/permissions.js';
import { applyProfile, type PreparedAgentProfile } from '../executor/profile.js';
import {
  addUsage,
  emptyUsage,
  normalizeUsage,
  subtractUsage,
  type AgentActivity,
  type AgentRequest,
  type AgentResult,
  type CallPlan,
  type Executor,
  type ExecutorContext,
  type Usage,
} from '../executor/types.js';
import type { JournalCall, JournalCallContent, JournalOutcome, RerunInfo } from '../journal/types.js';
import { toHost } from '../vm/marshal.js';
import type { AgentRecord, RunContext, WorkflowInstance } from './context.js';
import { canonicalJson, sha256 } from './hash.js';
import { defaultLabel, parseAgentOptions, type AgentOptions } from './options.js';
import {
  MAX_STRUCTURED_OUTPUT_FAILURES,
  compileSchema,
  extractJson,
  structuredOutputPrompt,
  structuredRetryPrompt,
  type CompiledSchema,
} from './schema.js';
import type { Scope } from './scope.js';
import type { Worktree } from './worktree.js';

interface PreparedCall {
  run: RunContext;
  scope: Scope;
  options: AgentOptions;
  executor: Executor;
  profile: PreparedAgentProfile;
  model: string | undefined;
  allowedModels: readonly string[] | undefined;
  schema: CompiledSchema | undefined;
  canWrite: boolean;
  /** The executor's translation of the permissions (gaps, read-only guarantee). */
  plan: CallPlan;
  ref: AgentCallRef;
  journalCall: JournalCall;
  record: AgentRecord;
  /** Resumed run: why the call runs again, and the saved result it replaces. */
  rerun: RerunInfo | undefined;
  previous: { value: unknown } | undefined;
}

type LiveResult =
  | { status: 'ok'; value: unknown }
  | { status: 'skipped' }
  | { status: 'error'; error: ErrorInfo; thrown: boolean; retryable?: boolean; resetsAt?: number };

type AgentFailure = ErrorInfo & { retryable?: boolean; resetsAt?: number };
type AttemptResult = Omit<AgentResult, 'error'> & { error?: AgentFailure };

interface Progress {
  attempts: number;
  permissionGaps?: CallPlan['gaps'];
  worktree: WorktreeOutcome | undefined;
  harness: HarnessInfo | undefined;
}

/**
 * agent(prompt, opts). The synchronous part (validation, authorization, caps,
 * scope registration) runs in call order; the call then goes through the
 * journal, the concurrency semaphore and the executor.
 *
 * Returns the text, the validated structured object, or null (skipped, or
 * terminal error). Throws for misuse, caps, budget, invalid schema, missing
 * capability, and structured output that never matched.
 */
export async function runAgent(
  run: RunContext,
  instance: WorkflowInstance,
  scope: Scope,
  prompt: unknown,
  rawOptions: unknown,
  node?: string,
): Promise<unknown> {
  if (typeof prompt !== 'string') {
    throw new WorkflowError('INVALID_ARGUMENT', 'agent() expects a prompt string as its first argument', { kind: 'TypeError', messageKey: 'runtime.agent.prompt' });
  }
  const options = parseAgentOptions(toHost(rawOptions));

  const declaredExecutor = options.dw.executor;
  const executorId = run.simulated ? run.defaultExecutor : declaredExecutor ?? run.defaultExecutor;
  if (executorId === undefined) {
    throw new WorkflowError('NO_EXECUTOR', 'no executor for this agent: set agent({ dw: { executor } }) or the run defaultExecutor', { messageKey: 'runtime.agent.noExecutor' });
  }
  const executor = run.executors.get(executorId);
  if (!executor) {
    const known = run.executors.ids().join(', ') || 'none';
    throw new WorkflowError('UNKNOWN_EXECUTOR', `unknown executor "${executorId}" (registered: ${known})`, {
      messageKey: 'runtime.agent.unknownExecutor', params: { executor: executorId, known },
    });
  }
  const model = run.authorizer.authorize(executorId, options.model);
  const allowedModels = run.authorizer.allowedModels(executorId);
  const requestedExecutor = run.simulated && declaredExecutor !== undefined && declaredExecutor !== executorId
    ? { requestedExecutor: declaredExecutor } : {};
  if (options.agentType !== undefined && !executor.capabilities.agentType) {
    throw new WorkflowError('CAPABILITY', `executor "${executorId}" cannot run agentType "${options.agentType}"`, {
      messageKey: 'runtime.agent.agentType', params: { executor: executorId, agentType: options.agentType },
    });
  }
  const schema = options.schema === undefined ? undefined : compileSchema(options.schema);
  // The executor translates the permissions (D6) and may refuse the call.
  const input = {
    permissions: options.dw.permissions,
    ...(model === undefined ? {} : { model }),
    ...(allowedModels === undefined ? {} : { allowedModels }),
    ...(options.effort === undefined ? {} : { effort: options.effort }),
    ...(options.agentType === undefined ? {} : { agentType: options.agentType }),
    ...(schema === undefined ? {} : { schema: schema.schema }),
  };
  const profile: PreparedAgentProfile = run.simulated
    ? { prompt, permissions: { mode: 'read-only', tools: { allow: [] } } }
    : executor.prepare?.({ ...input, prompt }, options.dw) ?? applyProfile({ ...input, prompt }, options.dw, undefined, undefined);
  const plan = planCall(executor, {
    ...input,
    permissions: profile.permissions,
    ...(profile.mcpServers === undefined ? {} : { mcpServers: profile.mcpServers }),
  });
  if (profile.mcpRemoved) {
    plan.gaps.push(localizeGap({
      kind: 'mcp',
      message: 'Les serveurs MCP du profil sont désactivés pour cet appel en lecture seule.',
      messageKey: 'permission.mcp',
    }, currentLocale(), 'runtime'));
  }
  const writer = !plan.readOnly;

  run.checkAgentCap();
  run.agentCount++;
  const seq = run.callSeq++;
  const callId = `a${seq}`;
  const label = options.label ?? defaultLabel(prompt);

  const content: JournalCallContent = {
    prompt,
    executor: executorId,
    ...requestedExecutor,
    ...(run.simulated ? { simulatedLabel: label } : {}),
    protocolVersion: profile.fingerprint === undefined ? executor.protocolVersion : `${executor.protocolVersion}:${profile.fingerprint}`,
    permissions: profile.permissions,
    ...(model === undefined ? {} : { model }),
    // The policy of this harness only. Allowing another one must not discard the call.
    ...(allowedModels === undefined ? {} : { allowedModels: [...allowedModels].sort() }),
    ...(options.effort === undefined ? {} : { effort: options.effort }),
    ...(schema === undefined ? {} : { schema: schema.schema }),
    ...(options.isolation === undefined ? {} : { isolation: options.isolation }),
    ...(options.agentType === undefined ? {} : { agentType: options.agentType }),
  };
  const contentHash = sha256(canonicalJson(content));
  const { index, slot, occurrence } = scope.registerCall(contentHash);
  if (scope.noteIssue(run.epoch)) run.markRacy(scope.path);

  const phase = options.phase ?? instance.currentPhase;
  const ref: AgentCallRef = {
    callId,
    path: scope.path,
    index,
    slot,
    label,
    executor: executorId,
    ...requestedExecutor,
    ...(phase === undefined ? {} : { phase }),
    ...(model === undefined ? {} : { model }),
    ...(node === undefined ? {} : { node }),
  };
  const journalCall: JournalCall = {
    runId: run.runId,
    callId,
    seq,
    identity: { path: scope.path, contentHash, occurrence, key: `${scope.path}|${contentHash}#${occurrence}` },
    path: scope.path,
    index,
    slot,
    canWrite: writer,
    freshInputs: scope.hasFreshInputs(),
    content,
    label,
    ...(phase === undefined ? {} : { phase }),
  };
  const record: AgentRecord = {
    callId,
    seq,
    path: scope.path,
    index,
    slot,
    label,
    executor: executorId,
    ...requestedExecutor,
    status: 'running',
    canWrite: writer,
    attempts: 0,
    usage: emptyUsage(),
    durationMs: 0,
    ...(phase === undefined ? {} : { phase }),
    ...(model === undefined ? {} : { model }),
  };
  run.agents.push(record);

  const decision = await run.journal.begin(journalCall);
  if (run.stopped) {
    record.status = 'error';
    record.error = abortedResult().error;
    return null;
  }
  if (decision.kind === 'hit') {
    const { value, source, usage, permissionGaps } = decision.outcome;
    run.replayUsage(usage);
    record.status = 'cached';
    if (source) record.source = source;
    run.events.emit({
      type: 'agent.cached',
      call: ref,
      ...(source === undefined ? {} : { source }),
      ...(usage === undefined ? {} : { originalUsage: usage }),
      ...(permissionGaps === undefined ? {} : { originalPermissionGaps: permissionGaps }),
    });
    return value;
  }
  if (decision.rerun) record.rerun = decision.rerun;

  return executeLive({
    run,
    scope,
    options,
    executor,
    profile,
    model,
    allowedModels,
    schema,
    canWrite: writer,
    plan,
    ref,
    journalCall,
    record,
    rerun: decision.rerun,
    previous: decision.previous,
  });
}

async function executeLive(call: PreparedCall): Promise<unknown> {
  // Busy until the outcome is recorded: the journal must not declare a saved
  // call removed while a live agent can still lead the script to it.
  call.run.enterBusy();
  try {
    return await executeLiveBusy(call);
  } finally {
    call.run.leaveBusy();
  }
}

async function executeLiveBusy(call: PreparedCall): Promise<unknown> {
  const { run, scope, record } = call;
  const startedAt = Date.now();
  const usage = emptyUsage();
  const progress: Progress = { attempts: 0, worktree: undefined, harness: undefined };
  let result: LiveResult;

  scope.inFlight++;
  try {
    await run.semaphore.acquire();
    try {
      result = await runInSlot(call, usage, progress);
    } finally {
      run.semaphore.release();
    }
  } finally {
    scope.inFlight--;
    run.epoch++;
  }
  // Keep a failed stop as evidence. Other replies arriving after cancellation cannot be reused.
  const unconfirmed = result.status === 'error' && result.error.code === 'STOP_UNCONFIRMED';
  const interrupted = run.stopped && !unconfirmed ? { interrupted: true } : {};
  if (interrupted.interrupted) result = abortedResult();

  const durationMs = Date.now() - startedAt;
  record.attempts = progress.attempts;
  record.usage = usage;
  record.durationMs = durationMs;
  if (progress.worktree) record.worktree = progress.worktree;
  if (progress.harness) record.harness = progress.harness;
  const worktree = progress.worktree ? { worktree: progress.worktree } : {};
  const harness = progress.harness ? { harness: progress.harness } : {};

  let outcome: JournalOutcome;
  if (result.status === 'ok') {
    record.status = 'ok';
    outcome = { status: 'ok', value: result.value, usage, attempts: progress.attempts };
    noteFreshResult(call, result.value);
    run.events.emit({ type: 'agent.end', call: call.ref, status: 'ok', attempts: progress.attempts, usage, durationMs, ...worktree, ...harness });
  } else if (result.status === 'skipped') {
    record.status = 'skipped';
    outcome = { status: 'skipped', value: null, usage, attempts: progress.attempts, ...interrupted };
    noteFreshResult(call, null);
    run.events.emit({ type: 'agent.end', call: call.ref, status: 'skipped', attempts: progress.attempts, usage, durationMs, ...worktree, ...harness });
  } else {
    record.status = 'error';
    record.error = result.error;
    outcome = {
      status: 'error',
      value: null,
      usage,
      attempts: progress.attempts,
      error: result.error,
      ...interrupted,
    };
    noteFreshResult(call, null);
    run.events.emit({
      type: 'agent.error',
      call: call.ref,
      error: result.error,
      thrown: result.thrown,
      ...(result.retryable === undefined ? {} : { retryable: result.retryable }),
      ...(result.resetsAt === undefined ? {} : { resetsAt: result.resetsAt }),
      attempts: progress.attempts,
      usage,
      durationMs,
      ...worktree,
      ...harness,
    });
  }
  try {
    await run.journal.record(call.journalCall, {
      ...outcome,
      ...(progress.permissionGaps === undefined ? {} : { permissionGaps: progress.permissionGaps }),
      ...(progress.harness?.session === undefined ? {} : { harnessSession: progress.harness.session }),
    });
  } catch (error) {
    // The result cannot be kept: a resume would not know the call finished.
    run.fail(journalFailure(error, 'cannot record the result of an agent'));
  }

  if (result.status === 'ok') return result.value;
  if (result.status === 'error' && result.thrown) {
    throw new WorkflowError((result.error.code ?? 'SCRIPT_ERROR') as WorkflowError['code'], result.error.message, {
      name: result.error.name,
      kind: result.error.kind,
      ...(result.error.messageKey === undefined ? {} : { messageKey: result.error.messageKey }),
      ...(result.error.params === undefined ? {} : { params: result.error.params }),
      ...(result.error.origin === undefined ? {} : { origin: result.error.origin }),
      ...(result.error.locale === undefined ? {} : { locale: result.error.locale }),
    });
  }
  return null;
}

/** Everything that happens while the agent holds a concurrency slot. Never throws. */
async function runInSlot(call: PreparedCall, usage: Usage, progress: Progress): Promise<LiveResult> {
  const { run, options } = call;
  const isolation = run.simulated ? undefined : options.isolation;
  let worktree: Worktree | undefined;
  let safeToRelease = true;
  if (run.signal.aborted) return abortedResult();
  try {
    // The call may have waited for a slot while other agents spent the budget.
    run.checkBudget();
    if (isolation === 'worktree') {
      worktree = await run.worktrees.create(run.cwd, run.signal);
      call.record.worktree = { path: worktree.path, kept: true };
      call.journalCall.worktreePath = worktree.path;
    }
    if (run.signal.aborted) return abortedResult();
    const cwd = worktree?.cwd ?? run.cwd;
    const permissions = call.profile.permissions;
    for (const gap of call.plan.gaps) {
      const localized = localizeGap(gap);
      const { kind, ...descriptor } = localized;
      (progress.permissionGaps ??= []).push(localized);
      run.events.emit({
        type: 'permission.gap',
        call: call.ref,
        gap: kind,
        requested: permissions,
        ...descriptor,
      });
    }
    if (run.journal.start) {
      // Durably recorded as started before it can have any effect (D15:
      // a writer that never recorded its result is unfinished on resume).
      try {
        await run.journal.start(call.journalCall);
      } catch (error) {
        if (!run.stopped) run.fail(journalFailure(error, 'cannot record that an agent starts'));
        return abortedResult();
      }
    }
    if (run.signal.aborted) return abortedResult();
    run.checkBudget();
    run.events.emit({
      type: 'agent.start',
      call: call.ref,
      permissions,
      canWrite: call.canWrite,
      cwd,
      ...(options.effort === undefined ? {} : { effort: options.effort }),
      ...(isolation === undefined ? {} : { isolation }),
      ...(options.agentType === undefined ? {} : { agentType: options.agentType }),
      ...(call.rerun === undefined ? {} : { rerun: call.rerun }),
    });
    if (run.signal.aborted) return abortedResult();
    const result = await attemptLoop(call, cwd, usage, progress);
    safeToRelease = result.status !== 'error' || result.error.code !== 'STOP_UNCONFIRMED';
    return result;
  } catch (error) {
    const info = errorInfo(error);
    return { status: 'error', error: localizedError({ ...info, code: info.code ?? 'SCRIPT_ERROR' }, info.origin ?? 'runtime'), thrown: true };
  } finally {
    if (worktree) {
      const { kept } = safeToRelease ? await run.worktrees.release(worktree) : { kept: true };
      progress.worktree = { path: worktree.path, kept };
    }
  }
}

/**
 * Runs the executor. With a schema and an executor without native
 * structured output, validates the answer and relaunches with the error
 * message, up to MAX_STRUCTURED_OUTPUT_FAILURES failures, then throws.
 */
async function attemptLoop(call: PreparedCall, cwd: string, usage: Usage, progress: Progress): Promise<LiveResult> {
  const { run, executor, schema, options } = call;
  const native = executor.capabilities.structuredOutput === 'native';
  const firstPrompt = schema && !native ? structuredOutputPrompt(call.profile.prompt, schema.schema) : call.profile.prompt;
  let prompt = firstPrompt;
  let failures = 0;
  let stalls = 0;
  let sendSchema = schema !== undefined;

  for (let attempt = 1; ; attempt++) {
    if (attempt > 1) run.checkBudget();
    progress.attempts = attempt;
    const request: AgentRequest = {
      prompt,
      cwd,
      permissions: call.profile.permissions,
      label: call.ref.label,
      signal: run.signal,
      ...(call.profile.mcpServers === undefined ? {} : { mcpServers: call.profile.mcpServers }),
      ...(call.model === undefined ? {} : { model: call.model }),
      ...(call.allowedModels === undefined ? {} : { allowedModels: call.allowedModels }),
      ...(run.budgetTotal === null ? {} : { budget: run.budgetTotal }),
      ...(options.effort === undefined ? {} : { effort: options.effort }),
      ...(!sendSchema || schema === undefined ? {} : { schema: schema.schema }),
      ...(options.agentType === undefined ? {} : { agentType: options.agentType }),
      ...(call.ref.phase === undefined ? {} : { phase: call.ref.phase }),
    };
    const attempted = await runAttempt(call, request, attempt, usage);
    const { error: attemptedError, ...resultBase } = attempted.result;
    const result: AttemptResult = {
      ...resultBase,
      ...(attemptedError === undefined ? {} : { error: localizedError(attemptedError, 'harness') }),
    };
    const { stalledAfter } = attempted;
    if (result.model !== undefined || result.session !== undefined || result.observedModels !== undefined) {
      progress.harness = {
        ...(result.model === undefined ? {} : { model: result.model }),
        ...(result.session === undefined ? {} : { session: result.session }),
        ...(result.observedModels === undefined ? {} : { observedModels: [...result.observedModels] }),
      };
    }

    if (result.status === 'skipped') return { status: 'skipped' };
    const code = result.error?.code;
    if (result.status === 'error' && code === 'STOP_UNCONFIRMED') {
      const message = result.error?.message ?? 'the harness did not confirm the agent stopped';
      run.noteUnconfirmedStop(message, call.canWrite, 'harness');
      return {
        status: 'error', thrown: true,
        error: localizedError({ ...result.error, name: result.error?.name ?? 'AgentError', message, code, kind: 'Error' }, 'harness', 'STOP_UNCONFIRMED'),
      };
    }
    if (result.status === 'error' && stalledAfter !== undefined && !run.signal.aborted) {
      // As in Claude Code: the attempt starts over from the same prompt, at
      // most five times; files it already changed stay changed.
      stalls++;
      if (stalls > MAX_STALL_RESTARTS) {
        const message = `agent stalled on all ${MAX_STALL_RESTARTS + 1} attempts`;
        return {
          status: 'error', thrown: true,
          error: localizedError({
            name: 'AgentError', message, code: STALLED_ERROR_CODE, kind: 'Error',
            messageKey: 'runtime.agent.stalled', params: { attempts: MAX_STALL_RESTARTS + 1 },
          }, 'runtime'),
        };
      }
      if (!run.stopped) {
        run.events.emit({
          type: 'agent.activity',
          call: call.ref,
          attempt,
          activity: {
            kind: 'notice',
            level: 'warning',
            ...localizeDescriptor({
              code: STALLED_ERROR_CODE,
              message: `no output for ${describeDelay(stalledAfter)}: restarting from the same prompt (restart ${stalls} of ${MAX_STALL_RESTARTS})`,
              messageKey: 'runtime.agent.stallNotice',
              params: { ms: stalledAfter, restart: stalls, max: MAX_STALL_RESTARTS },
            }, currentLocale(), 'runtime'),
          },
        });
      }
      continue;
    }
    if (result.status === 'error' && code === 'OUTPUT_SCHEMA_REJECTED' && !native && sendSchema && !run.signal.aborted) {
      // The prompt already contains the schema. Keep validating it locally and
      // let the normal admission check account for this extra attempt.
      sendSchema = false;
      continue;
    }
    if (result.status === 'error' && (code === CAPABILITY_ERROR_CODE || code === STRUCTURED_OUTPUT_ERROR_CODE)) {
      // The executor found out at run time that it cannot do what was asked
      // (an unknown agentType), or the harness's own structured output
      // retries ran out: a script error, not a null, as in Claude Code.
      return {
        status: 'error',
        thrown: true,
        error: localizedError({
          ...result.error,
          name: result.error?.name ?? 'Error',
          message: result.error?.message ?? code,
          code,
          kind: 'Error',
        }, 'harness', code),
      };
    }
    if (result.status === 'error') {
      return {
        status: 'error',
        thrown: false,
        error: localizedError({
          ...result.error,
          name: result.error?.name ?? 'AgentError',
          message: result.error?.message ?? 'the agent failed',
          code: code ?? 'AGENT_ERROR',
          kind: 'Error',
        }, 'harness', 'AGENT_ERROR'),
        ...(typeof result.error?.retryable === 'boolean' ? { retryable: result.error.retryable } : {}),
        ...(typeof result.error?.resetsAt === 'number' && Number.isFinite(result.error.resetsAt) ? { resetsAt: result.error.resetsAt } : {}),
      };
    }
    const { allowedModels } = call;
    const observed = result.observedModels ?? (result.model === undefined ? [] : [result.model]);
    const unexpected = allowedModels === undefined ? undefined : observed.find((actual) =>
      !allowedModels.some((allowed) => executor.matchesModel?.(allowed, actual) ?? allowed === actual),
    );
    if (unexpected !== undefined) {
      return {
        status: 'error',
        thrown: true,
        error: localizedError({
          name: 'WorkflowError',
          message: `executor "${executor.id}" reported an unapproved model "${unexpected}"`,
          code: 'NOT_AUTHORIZED', kind: 'Error',
          messageKey: 'runtime.agent.unapprovedModel', params: { executor: executor.id, model: unexpected },
        }, 'runtime'),
      };
    }
    if (!schema) return { status: 'ok', value: result.text ?? '' };

    const candidate = native
      ? result.structured === undefined
        ? { found: false as const }
        : { found: true as const, value: result.structured }
      : result.structured !== undefined
        ? { found: true as const, value: result.structured }
        : extractJson(result.text);
    let problem: string;
    if (!candidate.found) {
      problem = native ? 'the agent completed without structured output' : 'no JSON object found in the answer';
    } else {
      const check = schema.validate(candidate.value);
      if (check.valid) return { status: 'ok', value: candidate.value };
      problem = check.error;
    }

    failures++;
    if (native) {
      return structuredFailure(`agent({schema}): executor "${executor.id}" returned no valid structured output: ${problem}`);
    }
    if (failures >= MAX_STRUCTURED_OUTPUT_FAILURES) {
      return structuredFailure(`agent({schema}): structured output retry cap (${MAX_STRUCTURED_OUTPUT_FAILURES}) exceeded, last error: ${problem}`);
    }
    if (run.signal.aborted) {
      return { status: 'error', thrown: false, error: localizedError({ name: 'AgentError', message: 'aborted', code: 'ABORTED', kind: 'Error', messageKey: 'runtime.agent.aborted' }, 'runtime') };
    }
    prompt = structuredRetryPrompt(firstPrompt, problem, result.text);
  }
}

/**
 * One executor call. Streamed usage (ctx.onUsage) is counted at once, in the
 * agent's and the run's usage, so the budget sees it; the final usage of the
 * result then replaces it. Activity and usage reported after run() returned
 * are ignored.
 */
async function runAttempt(
  call: PreparedCall,
  request: AgentRequest,
  attempt: number,
  usage: Usage,
): Promise<{ result: AgentResult; stalledAfter?: number }> {
  const { run, executor } = call;
  const stallMs = call.options.stallMs ?? run.stallMs;
  const stall = new AbortController();
  const watch = new StallWatch(stallMs, () => stall.abort(new WorkflowError(STALLED_ERROR_CODE, `no output for ${stallMs} ms`, {
    messageKey: 'runtime.agent.stallWatch', params: { ms: stallMs },
  })));
  let open = true;
  let reported = emptyUsage();
  const apply = (delta: Usage) => {
    addUsage(usage, delta);
    addUsage(run.usage, delta);
  };
  const trace = traced(() => run.trace?.attemptStart(call.ref, attempt, request, executor.capabilities.nativeTraces === true));
  const ctx: ExecutorContext = {
    runId: run.runId,
    callId: call.ref.callId,
    attempt,
    path: call.scope.path,
    ...(trace === undefined ? {} : { trace }),
    onActivity(activity) {
      if (!open || run.stopped) return;
      const clean = sanitizeActivity(activity);
      if (!clean) return;
      watch.observe(clean);
      run.events.emit({ type: 'agent.activity', call: call.ref, attempt, activity: clean });
    },
    onUsage(cumulative) {
      if (!open) return;
      watch.touch();
      const next = normalizeUsage(cumulative);
      apply(subtractUsage(next, reported));
      reported = next;
      if (!run.stopped) run.events.emit({ type: 'agent.usage', call: call.ref, attempt, usage: { ...usage } });
    },
  };
  let result: AgentResult;
  try {
    result = await callExecutor(executor, { ...request, signal: AbortSignal.any([request.signal, stall.signal]) }, ctx);
  } finally {
    watch.stop();
  }
  open = false;
  traced(() => run.trace?.attemptEnd(call.ref, attempt, result));
  if (result.usage !== undefined) {
    const final = normalizeUsage(result.usage);
    if (final.costUsd === undefined && reported.costUsd !== undefined) final.costUsd = reported.costUsd;
    apply(subtractUsage(final, reported));
  }
  return watch.fired ? { result, stalledAfter: stallMs } : { result };
}

/**
 * Notices when an attempt stops producing anything for `ms`, as Claude Code
 * does before it restarts an agent. Time spent in the agent's own tool calls,
 * or waiting for a usage limit to reset, does not count.
 */
class StallWatch {
  fired = false;
  private last = Date.now();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;
  private readonly tools = new Set<string>();
  private waitingForLimit = false;

  constructor(private readonly ms: number, private readonly onStall: () => void) {
    this.arm();
  }

  observe(activity: AgentActivity): void {
    // A sub-agent's activity shows the call is alive; its tools are not ours.
    if (!('parent' in activity && activity.parent !== undefined)) {
      if (activity.kind === 'tool-call') this.tools.add(activity.id);
      else if (activity.kind === 'tool-result') this.tools.delete(activity.id);
      // The model writes again: the results it was waiting for have arrived.
      else if (activity.kind === 'text') this.tools.clear();
      this.waitingForLimit = activity.kind === 'notice' && activity.code === 'USAGE_LIMIT';
    }
    this.touch();
  }

  touch(): void {
    this.last = Date.now();
    if (this.paused) this.clear();
    else this.arm();
  }

  stop(): void {
    this.stopped = true;
    this.clear();
  }

  private get paused(): boolean {
    return this.tools.size > 0 || this.waitingForLimit;
  }

  private arm(): void {
    if (this.timer !== undefined || this.stopped || this.fired || this.paused) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.check();
    }, Math.max(1, this.last + this.ms - Date.now()));
  }

  private clear(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private check(): void {
    if (this.stopped || this.fired || this.paused) return;
    if (Date.now() - this.last < this.ms) {
      this.arm();
      return;
    }
    this.fired = true;
    this.onStall();
  }
}

function describeDelay(ms: number): string {
  if (ms % 60_000 === 0) return `${ms / 60_000} min`;
  if (ms % 1000 === 0) return `${ms / 1000} s`;
  return `${ms} ms`;
}

const MAX_ACTIVITY_TEXT = 4000;

/** Activity as clients receive it: known kinds only, long texts cut. */
function sanitizeActivity(activity: AgentActivity): AgentActivity | undefined {
  if (activity === null || typeof activity !== 'object') return undefined;
  const parent = typeof (activity as { parent?: unknown }).parent === 'string' ? { parent: (activity as { parent: string }).parent } : {};
  switch (activity.kind) {
    case 'text':
      return typeof activity.text === 'string' ? { kind: 'text', text: clip(activity.text), ...parent } : undefined;
    case 'tool-call':
      return {
        kind: 'tool-call',
        id: String(activity.id),
        tool: String(activity.tool),
        ...(activity.input === undefined ? {} : { input: clipValue(activity.input) }),
        ...parent,
      };
    case 'tool-result':
      return {
        kind: 'tool-result',
        id: String(activity.id),
        ok: activity.ok === true,
        ...(typeof activity.tool === 'string' ? { tool: activity.tool } : {}),
        ...(typeof activity.output === 'string' ? { output: clip(activity.output) } : {}),
        ...parent,
      };
    case 'notice':
      return {
        kind: 'notice',
        level: activity.level === 'warning' ? 'warning' : 'info',
        ...localizeDescriptor({
          message: clip(String(activity.message)),
          ...(activity.code === undefined ? {} : { code: activity.code }),
          ...(activity.localizedMessage === undefined ? {} : { localizedMessage: activity.localizedMessage }),
          ...(activity.messageKey === undefined ? {} : { messageKey: activity.messageKey }),
          ...(activity.params === undefined ? {} : { params: activity.params }),
          ...(activity.origin === undefined ? {} : { origin: activity.origin }),
          ...(activity.locale === undefined ? {} : { locale: activity.locale }),
        }, currentLocale(), activity.origin ?? 'harness'),
      };
    default:
      return undefined;
  }
}

function clip(text: string): string {
  return text.length <= MAX_ACTIVITY_TEXT ? text : `${text.slice(0, MAX_ACTIVITY_TEXT)}${t('activity.truncated', { count: text.length - MAX_ACTIVITY_TEXT })}`;
}

/** Tool inputs can hold whole files: past the limit, a cut JSON preview replaces them. */
function clipValue(value: unknown): unknown {
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch {
    return t('activity.unserializable');
  }
  if (json === undefined) return undefined;
  if (json.length <= MAX_ACTIVITY_TEXT) return JSON.parse(json) as unknown;
  return clip(json);
}

function abortedResult(): Extract<LiveResult, { status: 'error' }> {
  return { status: 'error', thrown: false, error: localizedError({ name: 'AgentError', message: 'aborted', code: 'ABORTED', kind: 'Error', messageKey: 'runtime.agent.aborted' }, 'runtime') };
}

/**
 * Resumed run: a live result that differs from the saved one feeds the
 * calls issued after it in its lineage (JournalCall.freshInputs).
 */
function noteFreshResult(call: PreparedCall, value: unknown): void {
  if (!call.rerun) return;
  if (call.previous && canonicalJson(call.previous.value) === canonicalJson(value)) return;
  call.scope.markFresh();
}

function localizedError(
  info: Partial<AgentFailure> & { message: string },
  origin: MessageOrigin,
  fallbackCode?: string,
): AgentFailure {
  const base = errorInfo({
    ...info,
    name: info.name ?? (origin === 'harness' ? 'AgentError' : 'Error'),
    ...(info.code === undefined && fallbackCode === undefined ? {} : { code: info.code ?? fallbackCode }),
  });
  const localized = localizeDescriptor({ ...base, kind: info.kind ?? base.kind }, currentLocale(), info.origin ?? origin);
  return {
    ...localized,
    ...(info.retryable === undefined ? {} : { retryable: info.retryable }),
    ...(info.resetsAt === undefined ? {} : { resetsAt: info.resetsAt }),
  };
}

function journalFailure(error: unknown, context: string): WorkflowError {
  if (error instanceof WorkflowError && error.code.startsWith('JOURNAL_')) return error;
  return new WorkflowError('JOURNAL_IO', `${context}: ${errorInfo(error).message}`, { cause: error });
}

function structuredFailure(message: string): LiveResult {
  return { status: 'error', thrown: true, error: localizedError({ name: 'Error', message, code: 'STRUCTURED_OUTPUT', kind: 'Error' }, 'runtime') };
}

const STATUSES = new Set(['ok', 'skipped', 'error']);

/** Error code an executor returns when it cannot honour the request (makes agent() throw). */
export const CAPABILITY_ERROR_CODE = 'CAPABILITY';
/** The attempt produced nothing for stallMs on all its restarts. */
export const STALLED_ERROR_CODE = 'AGENT_STALLED';
/** Restarts after a stall, as in Claude Code: six attempts in all. */
export const MAX_STALL_RESTARTS = 5;
/** Error code of a harness whose own structured output retries ran out (makes agent() throw). */
export const STRUCTURED_OUTPUT_ERROR_CODE = 'STRUCTURED_OUTPUT';

/** A trace never changes the outcome of a run (D25). */
function traced<T>(hook: () => T): T | undefined {
  try {
    return hook();
  } catch {
    return undefined;
  }
}

/** An executor that throws or returns garbage is a terminal agent error, not a crash. */
async function callExecutor(executor: Executor, request: AgentRequest, ctx: ExecutorContext): Promise<AgentResult> {
  try {
    const result = await executor.run(request, ctx);
    if (result === null || typeof result !== 'object' || !STATUSES.has(result.status)) {
      return {
        status: 'error',
        error: localizedError({
          name: 'AgentError', message: `executor "${executor.id}" returned an invalid result`, code: 'EXECUTOR_PROTOCOL', kind: 'Error',
        }, 'harness'),
      };
    }
    return result;
  } catch (error) {
    return {
      status: 'error',
      error: localizedError({ name: 'AgentError', message: errorInfo(error).message, code: 'EXECUTOR_EXCEPTION', kind: 'Error' }, 'harness'),
    };
  }
}
