import type { ErrorInfo } from '../errors.js';
import type { Language, LocalizedDescriptor } from '../i18n.js';
import type { PermissionGap, PermissionGapKind } from '../executor/permissions.js';
import type { AgentActivity, AgentPermissions, Effort, Usage } from '../executor/types.js';
import type { JournalEntryRef, JournalOpenInfo, RerunInfo } from '../journal/types.js';
import type { WorkflowMeta } from '../script/meta.js';

/** Fields every event carries. `ts` is a host timestamp (ms since epoch). */
export interface EventEnvelope {
  runId: string;
  /** Unique to this invocation, including when it resumes an existing run. */
  executionId: string;
  /** Strictly increasing within an execution, starting at 0. */
  seq: number;
  ts: number;
  locale?: Language;
}

/** Identity of an agent call as shown to clients. */
export interface AgentCallRef {
  callId: string;
  /** Readable scope path, for example "pipe0[2].s1". Empty at the root. */
  path: string;
  /** Index of the call among the agent calls of its scope. */
  index: number;
  /** `path` plus the local index, for example "pipe0[2].s1/a0". */
  slot: string;
  label: string;
  phase?: string;
  executor: string;
  /** A simulation's declared executor, when the script chose another harness. */
  requestedExecutor?: string;
  model?: string;
  /**
   * Node of the static graph (`dw graph`) this call comes from, as
   * "agent:<offset>". Absent when the call site is not a direct agent() call
   * of the root script: an alias, agent passed as a callback, a child workflow.
   */
  node?: string;
}

export interface RunStartEvent {
  type: 'run.start';
  locale?: Language;
  meta: WorkflowMeta;
  concurrency: number;
  maxAgents: number;
  budget: number | null;
  simulated?: true;
  defaultExecutor?: string;
  /** Persisted journal: file, generation, and what a resume can reuse. */
  journal?: JournalOpenInfo;
}

export interface PhaseEvent {
  type: 'phase';
  title: string;
  /** Root path of the workflow that called phase(): "" or a child path like "wf0". */
  workflowPath: string;
}

export interface AgentStartEvent {
  type: 'agent.start';
  call: AgentCallRef;
  effort?: Effort;
  isolation?: 'worktree';
  agentType?: string;
  permissions: AgentPermissions;
  canWrite: boolean;
  cwd: string;
  /**
   * Resumed run only: why this call runs instead of being served from the
   * journal (changed, input-changed, new, after-writer, unfinished, failed,
   * removed), with the saved call it corresponds to and, for after-writer,
   * the writer that set the barrier.
   */
  rerun?: RerunInfo;
}

/** A resumed run served this call from the journal: no agent ran, nothing was spent. */
export interface AgentCachedEvent {
  type: 'agent.cached';
  call: AgentCallRef;
  /** The saved call whose result was served. */
  source?: JournalEntryRef;
  /** What the saved call cost when it ran. Not spent again: do not add it to the run usage. */
  originalUsage?: Usage;
  /** Warnings emitted when the saved call ran. No permissions were exercised on this hit. */
  originalPermissionGaps?: PermissionGap[];
}

/**
 * What a running agent did (text, tool call, tool result, notice), as the
 * executor reported it. Not journaled.
 */
export interface AgentActivityEvent {
  type: 'agent.activity';
  call: AgentCallRef;
  attempt: number;
  activity: AgentActivity;
}

/**
 * Usage of a running agent so far, all attempts of the call included. Sent
 * when the executor streams usage; agent.end and agent.error carry the final one.
 */
export interface AgentUsageEvent {
  type: 'agent.usage';
  call: AgentCallRef;
  attempt: number;
  usage: Usage;
}

/** Harness details of the last attempt, when the executor gave them. */
export interface HarnessInfo {
  /** Model the harness actually used, in its own naming. */
  model?: string;
  /** Model ids recorded by the harness for this attempt, including delegated calls when available. */
  observedModels?: readonly string[];
  /** Harness session (transcript) of the attempt. */
  session?: string;
}

export interface AgentEndEvent {
  type: 'agent.end';
  call: AgentCallRef;
  status: 'ok' | 'skipped';
  attempts: number;
  usage: Usage;
  durationMs: number;
  worktree?: WorktreeOutcome;
  harness?: HarnessInfo;
}

export interface AgentErrorEvent {
  type: 'agent.error';
  call: AgentCallRef;
  error: ErrorInfo;
  /** true when the error reaches the script as an exception, false when agent() returns null. */
  thrown: boolean;
  /** The executor says a later retry may succeed (USAGE_LIMIT, PROVIDER...). */
  retryable?: boolean;
  /** USAGE_LIMIT: when the provider's limit resets (ms since the epoch), if known. */
  resetsAt?: number;
  attempts: number;
  usage: Usage;
  durationMs: number;
  worktree?: WorktreeOutcome;
  harness?: HarnessInfo;
}

export interface LogEvent {
  type: 'log';
  message: string;
  path: string;
}

export interface PermissionGapEvent extends LocalizedDescriptor {
  type: 'permission.gap';
  call: AgentCallRef;
  gap: PermissionGapKind;
  requested: AgentPermissions;
  message: string;
  /** Tool names the gap is about, when it is about some tools only. */
  tools?: string[];
}

export type RunStatus = 'completed' | 'failed' | 'aborted';

export interface RunEndEvent {
  type: 'run.end';
  status: RunStatus;
  simulated?: true;
  usage: Usage;
  agentCount: number;
  durationMs: number;
  error?: ErrorInfo;
}

export interface WorktreeOutcome {
  path: string;
  /** false when the worktree stayed clean and was removed. */
  kept: boolean;
}

export type RunEventBody =
  | RunStartEvent
  | PhaseEvent
  | AgentStartEvent
  | AgentCachedEvent
  | AgentActivityEvent
  | AgentUsageEvent
  | AgentEndEvent
  | AgentErrorEvent
  | LogEvent
  | PermissionGapEvent
  | RunEndEvent;

export type RunEvent = RunEventBody & EventEnvelope;
export type RunEventType = RunEvent['type'];
export type RunEventOf<T extends RunEventType> = Extract<RunEvent, { type: T }>;
/** Receives an immutable snapshot. Returned promises are observed but never awaited. */
export type RunEventListener = (event: RunEvent) => void;
