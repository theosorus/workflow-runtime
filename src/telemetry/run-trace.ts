import { displayMessage } from '../i18n.js';
import type { AgentCallRef, RunEvent } from '../events/types.js';
import type { AgentRequest, AgentResult, AttemptTrace, Usage } from '../executor/types.js';
import type { Attributes } from './otlp.js';
import { clip, json, newTraceId, OpenSpan, traceparent, type Tracer } from './tracer.js';

/**
 * What the runtime tells a trace while a run goes (D25). Every hook is called
 * in a try block: a trace never changes the outcome of a run.
 */
export interface RunTraceHooks {
  onEvent(event: RunEvent): void;
  /**
   * An attempt is about to start. `nativeTraces`: the harness exports its own
   * spans under the returned context, so the runtime adds no model or tool span.
   */
  attemptStart(call: AgentCallRef, attempt: number, request: AgentRequest, nativeTraces: boolean): AttemptTrace | undefined;
  attemptEnd(call: AgentCallRef, attempt: number, result: AgentResult): void;
}

export interface RunTraceOptions {
  /** Span the run belongs to (a Builder turn). Absent: the run starts a new trace. */
  parent?: OpenSpan;
  /** Adds a span for the run itself, the root of the trace. Default: true. */
  runSpan?: boolean;
  /** `args` of the run, shown as the input of its span. */
  input?: unknown;
  /** Groups traces in Phoenix sessions. Default: the run id, shared by its resumes. */
  sessionId?: string;
}

interface AgentTrace {
  span: OpenSpan;
  native: boolean;
  /** Model span of the attempt running now, when the harness exports none. */
  model?: OpenSpan | undefined;
  tools: Map<string, OpenSpan>;
}

/**
 * Turns the events of one run into spans, in OpenInference conventions read
 * by Phoenix (spec/attributes/semantic-conventions.md, read on 2026-12-19):
 * the run (CHAIN), its phases (CHAIN), each agent call (AGENT), and for
 * harnesses that export nothing, each attempt (LLM, with tokens) and tool (TOOL).
 */
export class RunTrace implements RunTraceHooks {
  readonly traceId: string;
  private run: OpenSpan | undefined;
  /** Phases by title, for the agents that name them. */
  private readonly phases = new Map<string, OpenSpan>();
  /** Every phase, with the start of the next phase of its workflow. */
  private readonly phaseEnds = new Map<OpenSpan, number | undefined>();
  /** Phase running in each workflow (root "" or child path). */
  private readonly currentPhase = new Map<string, OpenSpan>();
  private readonly agents = new Map<string, AgentTrace>();
  private sessionId: string | undefined;
  private lastTs = 0;
  private runEnd: number | undefined;

  constructor(private readonly tracer: Tracer, private readonly options: RunTraceOptions = {}) {
    this.traceId = options.parent?.traceId ?? newTraceId();
    this.sessionId = options.sessionId;
  }

  onEvent(event: RunEvent): void {
    this.lastTs = Math.max(this.lastTs, event.ts);
    switch (event.type) {
      case 'run.start': {
        this.sessionId ??= event.runId;
        if (this.options.runSpan === false) return;
        this.run = new OpenSpan(this.traceId, event.meta.name || 'workflow', event.ts, {
          'openinference.span.kind': 'CHAIN',
          ...this.session(),
          ...input(this.options.input),
          metadata: json({
            runId: event.runId,
            executionId: event.executionId,
            description: event.meta.description || undefined,
            defaultExecutor: event.defaultExecutor,
            concurrency: event.concurrency,
            maxAgents: event.maxAgents,
            budget: event.budget,
            simulated: event.simulated,
            generation: event.journal?.generation,
          }),
        }, this.options.parent);
        return;
      }
      case 'phase': {
        // Agents of a phase can outlive it (pipeline): it ends at the run's end at the earliest.
        const previous = this.currentPhase.get(event.workflowPath);
        if (previous) this.phaseEnds.set(previous, event.ts);
        const span = new OpenSpan(this.traceId, event.title, event.ts, {
          'openinference.span.kind': 'CHAIN',
          ...this.session(),
          ...(event.workflowPath === '' ? {} : { metadata: json({ workflow: event.workflowPath }) }),
        }, this.root());
        this.phases.set(event.title, span);
        this.phaseEnds.set(span, undefined);
        this.currentPhase.set(event.workflowPath, span);
        return;
      }
      case 'agent.start': {
        const { call } = event;
        const span = new OpenSpan(this.traceId, call.label, event.ts, {
          'openinference.span.kind': 'AGENT',
          'agent.name': call.label,
          ...this.session(),
          ...(call.model === undefined ? {} : { 'llm.model_name': call.model }),
          'dw.call_id': call.callId,
          'dw.executor': call.executor,
          metadata: json({
            executor: call.executor,
            requestedExecutor: call.requestedExecutor,
            model: call.model,
            slot: call.slot,
            phase: call.phase,
            node: call.node,
            effort: event.effort,
            agentType: event.agentType,
            isolation: event.isolation,
            permissions: event.permissions.mode,
            canWrite: event.canWrite,
            cwd: event.cwd,
            rerun: event.rerun?.reason,
          }),
        }, this.parentOf(call));
        this.agents.set(call.callId, { span, native: false, tools: new Map() });
        return;
      }
      case 'agent.cached': {
        const { call } = event;
        const span = new OpenSpan(this.traceId, call.label, event.ts, {
          'openinference.span.kind': 'CHAIN',
          ...this.session(),
          'dw.call_id': call.callId,
          'dw.cached': true,
          metadata: json({ executor: call.executor, model: call.model, slot: call.slot, cached: true, source: event.source, originalUsage: event.originalUsage }),
        }, this.parentOf(call));
        span.status = { code: 'ok' };
        span.end(this.tracer, event.ts);
        return;
      }
      case 'agent.activity': {
        const agent = this.agents.get(event.call.callId);
        if (!agent) return;
        const { activity } = event;
        if (activity.kind === 'text') {
          agent.span.event('message', event.ts, { text: clip(activity.text, 20_000), ...(activity.parent === undefined ? {} : { parent: activity.parent }) });
        } else if (activity.kind === 'notice') {
          agent.span.event(activity.code ?? 'notice', event.ts, { message: displayMessage(activity), level: activity.level });
        } else if (!agent.native && activity.kind === 'tool-call') {
          const parent = (activity.parent === undefined ? undefined : agent.tools.get(activity.parent)) ?? agent.span;
          agent.tools.set(activity.id, new OpenSpan(this.traceId, activity.tool, event.ts, {
            'openinference.span.kind': 'TOOL',
            'tool.name': activity.tool,
            ...this.session(),
            ...input(activity.input),
          }, parent));
        } else if (!agent.native && activity.kind === 'tool-result') {
          const tool = agent.tools.get(activity.id);
          if (!tool) return;
          if (activity.output !== undefined) {
            tool.attributes['output.value'] = clip(activity.output, 20_000);
            tool.attributes['output.mime_type'] = 'text/plain';
          }
          tool.status = activity.ok ? { code: 'ok' } : { code: 'error' };
          tool.end(this.tracer, event.ts);
        }
        return;
      }
      case 'agent.end':
      case 'agent.error': {
        const agent = this.agents.get(event.call.callId);
        if (!agent) return;
        this.agents.delete(event.call.callId);
        const { span } = agent;
        for (const tool of agent.tools.values()) tool.end(this.tracer, event.ts);
        agent.model?.end(this.tracer, event.ts);
        const model = event.harness?.model ?? event.call.model;
        if (model !== undefined) span.attributes['llm.model_name'] = model;
        Object.assign(span.attributes, usageAttributes('dw.usage', event.usage));
        span.attributes['dw.attempts'] = event.attempts;
        if (event.harness?.session !== undefined) span.attributes['dw.harness_session'] = event.harness.session;
        if (event.worktree !== undefined) span.attributes['dw.worktree'] = event.worktree.path;
        if (event.type === 'agent.end') {
          span.status = { code: 'ok' };
          if (event.status === 'skipped') span.attributes['dw.skipped'] = true;
        } else {
          const message = displayMessage(event.error);
          span.status = { code: 'error', message };
          span.event('exception', event.ts, { 'exception.type': event.error.code ?? event.error.name, 'exception.message': message });
        }
        span.end(this.tracer, event.ts);
        return;
      }
      case 'permission.gap': {
        (this.agents.get(event.call.callId)?.span ?? this.run)?.event('permission.gap', event.ts, { message: displayMessage(event), gap: event.gap });
        return;
      }
      case 'log':
        this.run?.event('log', event.ts, { message: clip(event.message, 20_000), path: event.path });
        return;
      case 'run.end': {
        const run = this.run;
        if (!run) return;
        Object.assign(run.attributes, usageAttributes('dw.usage', event.usage));
        run.attributes['dw.status'] = event.status;
        run.attributes['dw.agent_count'] = event.agentCount;
        if (event.error) {
          const message = displayMessage(event.error);
          run.status = { code: 'error', message };
          run.event('exception', event.ts, { 'exception.type': event.error.code ?? event.error.name, 'exception.message': message });
        } else {
          run.status = { code: event.status === 'completed' ? 'ok' : 'error' };
        }
        this.runEnd = event.ts;
        return;
      }
      default:
        return;
    }
  }

  attemptStart(call: AgentCallRef, attempt: number, request: AgentRequest, nativeTraces: boolean): AttemptTrace | undefined {
    const agent = this.agents.get(call.callId);
    if (!agent) return undefined;
    agent.native = nativeTraces;
    const now = Date.now();
    if (attempt === 1) Object.assign(agent.span.attributes, input(request.prompt));
    if (!nativeTraces) {
      const model = request.model ?? call.model;
      agent.model = new OpenSpan(this.traceId, model ?? call.executor, now, {
        'openinference.span.kind': 'LLM',
        ...this.session(),
        ...(model === undefined ? {} : { 'llm.model_name': model }),
        ...input(request.prompt),
        ...(attempt === 1 ? {} : { 'dw.attempt': attempt }),
      }, agent.span);
    }
    return {
      traceparent: traceparent(this.traceId, agent.span.spanId),
      endpoint: this.tracer.tracesUrl,
      resource: { 'openinference.project.name': this.tracer.project },
    };
  }

  attemptEnd(call: AgentCallRef, _attempt: number, result: AgentResult): void {
    const agent = this.agents.get(call.callId);
    if (!agent) return;
    const out = output(result);
    Object.assign(agent.span.attributes, out);
    const span = agent.model;
    if (!span) return;
    agent.model = undefined;
    Object.assign(span.attributes, out);
    if (result.model !== undefined) span.attributes['llm.model_name'] = result.model;
    if (result.usage !== undefined) Object.assign(span.attributes, tokenAttributes(result.usage));
    span.status = result.status === 'error'
      ? { code: 'error', ...(result.error === undefined ? {} : { message: displayMessage(result.error) }) }
      : { code: 'ok' };
    span.end(this.tracer, Date.now());
  }

  /**
   * Closes what is still open and sends the run's span with its result. Called
   * once by the owner of the run, after runWorkflow settled.
   */
  finish(outcome: { output?: unknown } = {}): void {
    const end = Math.max(this.runEnd ?? Date.now(), this.lastTs);
    for (const agent of this.agents.values()) {
      for (const tool of agent.tools.values()) tool.end(this.tracer, end);
      agent.model?.end(this.tracer, end);
      agent.span.end(this.tracer, end);
    }
    this.agents.clear();
    for (const [phase, next] of this.phaseEnds) phase.end(this.tracer, next ?? end);
    if (this.run) {
      if (outcome.output !== undefined) {
        const text = typeof outcome.output === 'string' ? clip(outcome.output) : json(outcome.output);
        if (text !== undefined) {
          this.run.attributes['output.value'] = text;
          this.run.attributes['output.mime_type'] = typeof outcome.output === 'string' ? 'text/plain' : 'application/json';
        }
      }
      this.run.end(this.tracer, end);
    }
  }

  private root(): OpenSpan | undefined {
    return this.run ?? this.options.parent;
  }

  private parentOf(call: AgentCallRef): OpenSpan | undefined {
    return (call.phase === undefined ? undefined : this.phases.get(call.phase)) ?? this.root();
  }

  private session(): Attributes {
    return this.sessionId === undefined ? {} : { 'session.id': this.sessionId };
  }
}

function input(value: unknown): Attributes {
  if (value === undefined) return {};
  if (typeof value === 'string') return { 'input.value': clip(value), 'input.mime_type': 'text/plain' };
  const text = json(value);
  return text === undefined ? {} : { 'input.value': text, 'input.mime_type': 'application/json' };
}

function output(result: AgentResult): Attributes {
  if (result.structured !== undefined) {
    const text = json(result.structured);
    if (text !== undefined) return { 'output.value': text, 'output.mime_type': 'application/json' };
  }
  if (result.text !== undefined) return { 'output.value': clip(result.text), 'output.mime_type': 'text/plain' };
  if (result.error !== undefined) return { 'output.value': displayMessage(result.error), 'output.mime_type': 'text/plain' };
  return {};
}

/** OpenInference token counts. The prompt count includes the cached part, as its details say. */
export function tokenAttributes(usage: Usage): Attributes {
  const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
  return {
    'llm.token_count.prompt': prompt,
    'llm.token_count.completion': usage.output,
    'llm.token_count.total': prompt + usage.output,
    ...(usage.cacheRead > 0 ? { 'llm.token_count.prompt_details.cache_read': usage.cacheRead } : {}),
    ...(usage.cacheWrite > 0 ? { 'llm.token_count.prompt_details.cache_write': usage.cacheWrite } : {}),
    ...(usage.costUsd === undefined ? {} : { 'llm.cost.total': usage.costUsd }),
  };
}

/** Usage under our own names: Phoenix counts tokens on LLM spans only, never twice. */
function usageAttributes(prefix: string, usage: Usage): Attributes {
  return {
    [`${prefix}.input_tokens`]: usage.input,
    [`${prefix}.output_tokens`]: usage.output,
    [`${prefix}.cache_read_tokens`]: usage.cacheRead,
    [`${prefix}.cache_write_tokens`]: usage.cacheWrite,
    ...(usage.costUsd === undefined ? {} : { [`${prefix}.cost_usd`]: usage.costUsd }),
  };
}
