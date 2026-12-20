/**
 * Executor contract (open question Q4, shaped by the Claude Code and OpenCode
 * adapters). An executor runs one agent on one harness.
 *
 * The runtime calls, for each agent() call:
 *   1. `plan(input)` (optional), synchronously, before the journal: the
 *      executor translates the abstract permissions (D6) and may refuse the
 *      call by throwing (unsupported model, option...);
 *   2. `run(request, ctx)` for every attempt, with `ctx.onActivity` and
 *      `ctx.onUsage` for what happens while the agent runs.
 * `close()` releases what the executor holds (a server process, for example);
 * the owner of the executor calls it, never the runtime.
 */

import type { Diagnostic } from '../errors.js';
import type { PermissionGap } from './permissions.js';
import type { PreparedAgentProfile, ProfileMcpServer, ProfileSelection } from './profile.js';

export type StructuredOutputSupport = 'native' | 'none';

export interface ExecutorCapabilities {
  /**
   * 'native': the harness guarantees output matching the schema (it validates
   * and retries itself). 'none': the runtime validates and relaunches.
   */
  structuredOutput: StructuredOutputSupport;
  /** The harness can guarantee that an agent writes nothing (D6). */
  enforceReadOnly: boolean;
  /** The harness applies tool allow and deny lists. */
  toolLists: boolean;
  /** Usage is reported while the agent runs (ctx.onUsage), not only at the end. */
  streamingUsage: boolean;
  /** A running agent stops when its signal aborts. */
  cancel: boolean;
  /** The runtime can give the agent MCP servers of its choosing. */
  mcp: boolean;
  /** The runtime can give the agent skills of its choosing. */
  skills: boolean;
  /**
   * The harness resolves `agentType` (custom subagent types). Not in the
   * initial list of capabilities: added so that the runtime can refuse an
   * `agentType` before launching the agent.
   */
  agentType: boolean;
  /**
   * The harness exports its own spans (OTLP) under ExecutorContext.trace: the
   * runtime then adds no model or tool span of its own for the call (D25).
   */
  nativeTraces?: boolean;
}

export type PermissionMode = 'read-only' | 'write';

export interface ToolLists {
  allow?: string[];
  deny?: string[];
}

/** Abstract permissions of one agent (D6), under `opts.dw.permissions`. */
export interface AgentPermissions {
  mode: PermissionMode;
  tools?: ToolLists;
}

export type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
/** Claude Code also accepts an integer effort. */
export type Effort = EffortLevel | number;

export type JsonSchema = Record<string, unknown>;

export interface AgentRequest {
  prompt: string;
  model?: string;
  /** Explicit model policy from the runtime, where available. */
  allowedModels?: readonly string[];
  /** Workflow output-token ceiling, if token accounting constrains this run. */
  budget?: number;
  effort?: Effort;
  /** Working directory of the agent: the run cwd, or a git worktree. */
  cwd: string;
  schema?: JsonSchema;
  permissions: AgentPermissions;
  /** MCP selection resolved against the user's profile. Absent keeps native defaults. */
  mcpServers?: Record<string, ProfileMcpServer>;
  agentType?: string;
  label: string;
  phase?: string;
  signal: AbortSignal;
}

export interface Usage {
  /** Input tokens not read from the prompt cache. */
  input: number;
  /** Generated tokens, reasoning included. The budget counts these. */
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd?: number;
}

export type AgentStatus = 'ok' | 'skipped' | 'error';

/**
 * Stable error codes an executor returns. CAPABILITY and STRUCTURED_OUTPUT
 * make agent() throw. STOP_UNCONFIRMED stops the run.
 */
export const AGENT_ERROR_CODES = [
  /** The executor cannot honour the request (unknown agentType...). */
  'CAPABILITY',
  /** No output matching the schema after the harness's own retries. */
  'STRUCTURED_OUTPUT',
  /** An optional native format was refused before inference. Retry with the JSON prompt alone. */
  'OUTPUT_SCHEMA_REJECTED',
  /** The provider's usage or rate limit: retrying later can work. See `resetsAt`. */
  'USAGE_LIMIT',
  /** Credentials missing, expired or refused. */
  'AUTH',
  /** Billing: no credit, payment required. */
  'BILLING',
  /** Unknown or unavailable model. */
  'MODEL',
  /** Provider-side failure (overloaded, server error). */
  'PROVIDER',
  /** The context window was exceeded. */
  'CONTEXT',
  /** The provider's content filter blocked the answer. */
  'CONTENT_FILTER',
  /** The answer hit the output token limit. */
  'OUTPUT_LENGTH',
  /** The agent hit the executor's turn limit. */
  'MAX_TURNS',
  /** The harness could not be started or reached, or broke its protocol. */
  'HARNESS',
  /** The run signal aborted the agent. */
  'ABORTED',
  /** The harness cannot confirm that an in-flight call has stopped. */
  'STOP_UNCONFIRMED',
  /** Anything else. */
  'AGENT_ERROR',
] as const;

export type AgentErrorCode = (typeof AGENT_ERROR_CODES)[number];

export interface AgentError extends Diagnostic {
  retryable?: boolean;
  resetsAt?: number;
}

export interface AgentResult {
  status: AgentStatus;
  /** Final text of the agent. */
  text?: string;
  /** Structured output, for executors with native structured output. */
  structured?: unknown;
  /** Final usage of the attempt. Replaces what ctx.onUsage reported. */
  usage?: Usage;
  error?: AgentError;
  /** Model the harness actually used, in its own naming. */
  model?: string;
  /** Model ids observed in the harness's usage data, including subagents when reported. */
  observedModels?: readonly string[];
  /** Harness session (transcript) of the attempt, to find it again. */
  session?: string;
}

/** Something the agent did while running, normalized across harnesses. */
export interface AgentNotice extends Diagnostic {
  kind: 'notice';
  level: 'info' | 'warning';
}

export type AgentActivity =
  | { kind: 'text'; text: string; parent?: string }
  | { kind: 'tool-call'; id: string; tool: string; input?: unknown; parent?: string }
  | { kind: 'tool-result'; id: string; tool?: string; ok: boolean; output?: string; parent?: string }
  | AgentNotice;

export interface ExecutorContext {
  runId: string;
  callId: string;
  /** 1 for the first attempt, then 2, 3... when the runtime relaunches for a schema mismatch. */
  attempt: number;
  /** Readable path of the scope that issued the call. */
  path: string;
  /** Reports activity while the agent runs. Ignored once run() has returned. */
  onActivity(activity: AgentActivity): void;
  /**
   * Reports the usage of this attempt so far (cumulative, not a delta). The
   * runtime counts it at once (budget, events) and reconciles with
   * AgentResult.usage at the end. Ignored once run() has returned.
   */
  onUsage(usage: Usage): void;
  /** Present when the run exports traces (D25). A harness that can should nest its spans under it. */
  trace?: AttemptTrace;
}

/** Trace context of one attempt. */
export interface AttemptTrace {
  /** W3C traceparent of the agent's span. */
  traceparent: string;
  /** OTLP/HTTP traces URL (…/v1/traces), protobuf encoding. */
  endpoint: string;
  /** Resource attributes for the harness's spans, such as the Phoenix project. */
  resource: Record<string, string>;
}

/** What plan() receives: the parts of a call that decide whether and how it can run. */
export interface CallPlanInput {
  permissions: AgentPermissions;
  mcpServers?: Record<string, ProfileMcpServer>;
  model?: string;
  allowedModels?: readonly string[];
  effort?: Effort;
  agentType?: string;
  schema?: JsonSchema;
}

export interface CallPlan {
  /** What the executor cannot enforce: one permission.gap event each, never ignored (D6). */
  gaps: PermissionGap[];
  /**
   * The executor guarantees that the agent writes nothing. Only taken into
   * account for mode 'read-only'; decides `canWrite` for the journal (D15).
   */
  readOnly: boolean;
}

export interface Executor {
  readonly id: string;
  /** Part of a call's identity: a new protocol version invalidates journal entries. */
  readonly protocolVersion: string;
  readonly capabilities: ExecutorCapabilities;
  /** Applies a user profile before permissions are planned and the call is journaled. */
  prepare?(input: CallPlanInput & { prompt: string }, selection: ProfileSelection): PreparedAgentProfile;
  /**
   * Checks and translates one call before it is journaled. Throws to refuse
   * it (agent() throws). Without plan(), the capabilities decide.
   */
  plan?(input: CallPlanInput): CallPlan;
  /** Reconciles a requested model alias with a model id reported by this harness. */
  matchesModel?(allowed: string, observed: string): boolean;
  run(request: AgentRequest, ctx: ExecutorContext): Promise<AgentResult>;
  close?(): Promise<void>;
}

export function emptyUsage(): Usage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}

export function addUsage(target: Usage, delta: Usage | undefined): void {
  if (!delta) return;
  target.input += finite(delta.input);
  target.output += finite(delta.output);
  target.cacheRead += finite(delta.cacheRead);
  target.cacheWrite += finite(delta.cacheWrite);
  if (delta.costUsd !== undefined && Number.isFinite(delta.costUsd)) {
    target.costUsd = (target.costUsd ?? 0) + delta.costUsd;
  }
}

/** a - b, field by field. The cost is kept only when `a` has one. */
export function subtractUsage(a: Usage, b: Usage): Usage {
  const out: Usage = {
    input: finite(a.input) - finite(b.input),
    output: finite(a.output) - finite(b.output),
    cacheRead: finite(a.cacheRead) - finite(b.cacheRead),
    cacheWrite: finite(a.cacheWrite) - finite(b.cacheWrite),
  };
  if (a.costUsd !== undefined && Number.isFinite(a.costUsd)) out.costUsd = a.costUsd - finiteOrZero(b.costUsd);
  return out;
}

/** A usage object with finite numbers only, from anything an executor sends. */
export function normalizeUsage(value: unknown): Usage {
  const v = (value ?? {}) as Partial<Record<keyof Usage, unknown>>;
  const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
  const out: Usage = { input: num(v.input), output: num(v.output), cacheRead: num(v.cacheRead), cacheWrite: num(v.cacheWrite) };
  if (typeof v.costUsd === 'number' && Number.isFinite(v.costUsd)) out.costUsd = v.costUsd;
  return out;
}

function finite(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

function finiteOrZero(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) ? value : 0;
}
