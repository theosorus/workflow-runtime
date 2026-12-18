import type { PermissionGap } from '../executor/permissions.js';
import type { AgentPermissions, Effort, JsonSchema, Usage } from '../executor/types.js';

/**
 * Interface between agent() and the run journal. `NoReuseJournal` never
 * reuses anything; `FileJournal` persists the run and implements D15 on
 * resume (structural identity, cache released in original completion order,
 * barriers set by writers).
 *
 * Call order for one agent: begin, then for a live call start (when the
 * executor is about to launch, after the concurrency slot and the worktree)
 * and record. The optional methods let simple journals (tests,
 * NoReuseJournal) ignore what they do not need.
 */
export interface Journal {
  /** Run id the journal is bound to (a FileJournal owns one run directory). */
  readonly runId?: string;
  /**
   * Called once before the script runs. A FileJournal takes its lock, reads
   * the journal to resume, and writes the generation header here. Rejecting
   * makes runWorkflow reject before the run starts.
   */
  open?(run: JournalRunInfo): Promise<JournalOpenInfo | undefined>;
  /**
   * Called for every agent() call that passed validation, authorization and
   * the caps, before it runs. Asynchronous because a "hit" may have to wait
   * for earlier results and the writers that might have affected this call.
   */
  begin(call: JournalCall): Promise<JournalDecision>;
  /**
   * A live call is about to launch its executor. Resolves once the call is
   * durably recorded as started. Rejecting fails the run (the agent is not
   * launched unrecorded).
   */
  start?(call: JournalCall): Promise<void>;
  /**
   * Outcome of a call that went live (including skipped and failed ones).
   * Cancelled calls report an interrupted outcome before end().
   */
  record(call: JournalCall, outcome: JournalOutcome): Promise<void>;
  /** A scope's call order turned out to depend on response times. */
  racy?(path: string): void;
  /** End of the run, whatever its status. */
  end(summary: JournalRunSummary): Promise<void>;
}

/** What a journal may observe of the run it serves (D15 quiescence rule). */
export interface JournalRunProbe {
  /** Some host operation that can lead to new agent() calls is in progress (live agents, child workflow loading). */
  busy(): boolean;
  /** Called each time the run stops being busy. Returns a function that removes the listener. */
  onIdle(listener: () => void): () => void;
}

export interface JournalRunInfo {
  runId: string;
  executionId?: string;
  simulated?: true;
  /** meta.name of the root script. */
  workflow: string;
  /** sha256 of the root script source. */
  scriptHash: string;
  /** Opaque fingerprint of the execution context, independent of script edits. */
  contextKey?: string;
  /** Opaque fingerprint of arguments and run options used to recognize an unchanged plan. */
  planKey?: string;
  /** Confirms file-backed child workflows still match the previous generation. */
  verifyChildScripts?(scripts: readonly JournalScriptDependency[]): Promise<boolean>;
  probe: JournalRunProbe;
}

export interface JournalScriptDependency {
  path: string;
  hash: string;
}

export interface JournalOpenInfo {
  /** Journal file. */
  path: string;
  /** 0 for a fresh run, then 1, 2... for each resume of the same run. */
  generation: number;
  /** Set when the run resumes: the generation resumed and the saved calls available for reuse. */
  resumed?: { fromGeneration: number; entries: number; discarded?: JournalDiscard };
}

export interface JournalDiscard {
  reason: 'context-changed';
  entries: number;
}

/** Everything that determines what an agent does. Hashed into `identity.contentHash`. */
export interface JournalCallContent {
  prompt: string;
  executor: string;
  requestedExecutor?: string;
  /** The built-in simulator includes the step label in its text response. */
  simulatedLabel?: string;
  protocolVersion: string;
  /** Effective model: the requested one, or the configured default model. */
  model?: string;
  /** Models the policy allows on this executor, sorted. Absent when unrestricted. */
  allowedModels?: string[];
  effort?: Effort;
  schema?: JsonSchema;
  isolation?: 'worktree';
  agentType?: string;
  /** Effective permissions (defaults applied); `canWrite` says what is guaranteed. */
  permissions: AgentPermissions;
}

export interface JournalCallIdentity {
  /** Scope path, for example "pipe0[2].s1". */
  path: string;
  /** sha256 of the canonical JSON of the content. */
  contentHash: string;
  /** Rank among the calls with the same content in the same scope. */
  occurrence: number;
  /** `${path}|${contentHash}#${occurrence}` */
  key: string;
}

export interface JournalCall {
  runId: string;
  callId: string;
  /** Managed worktree root, when created before a live launch. */
  worktreePath?: string;
  /** Issue order within the run, starting at 0. Cached and live calls share it. */
  seq: number;
  identity: JournalCallIdentity;
  path: string;
  /** Index among the agent calls of the scope. */
  index: number;
  /** Position in the scope: path plus local index, for example "pipe0[2].s1/a0". */
  slot: string;
  /** false only when the executor guarantees read-only (D6, D15). */
  canWrite: boolean;
  /**
   * A result produced live during this run, and different from the saved
   * one, reached this call's lineage before it was issued: its scope or a
   * parent scope, a previous stage of its pipeline item, or a parallel(),
   * pipeline() or workflow() call that its scope awaited. Lets a resume
   * tell "the input changed" from "the call was edited". A heuristic, not
   * data-flow tracking.
   */
  freshInputs: boolean;
  content: JournalCallContent;
  label: string;
  phase?: string;
}

export type JournalDecision =
  | {
      kind: 'live';
      /** Set on a resumed run: why this call runs instead of being served from the journal. */
      rerun?: RerunInfo;
      /** Saved successful result of the corresponding call (same identity, or same slot), to tell whether the new one differs. */
      previous?: { value: unknown };
    }
  | { kind: 'hit'; outcome: JournalHit };

export interface JournalHit {
  /** The value agent() returns: text or structured object. */
  value: unknown;
  /** Usage of the run that produced this result (not spent again). */
  usage?: Usage;
  permissionGaps?: PermissionGap[];
  source?: JournalEntryRef;
}

/** A call recorded in an earlier generation of the run. */
export interface JournalEntryRef {
  generation: number;
  /** Start order within that generation. */
  seq: number;
  callId: string;
  slot: string;
  label: string;
}

/**
 * Why a call of a resumed run runs live.
 *
 * - changed: no saved call has this identity, and a call with other content stood at this slot.
 * - input-changed: same as changed, but only the prompt differs and a new result reached the
 *   call's lineage before it was issued (the change most likely comes from that input).
 * - new: no saved call has this identity nor stood at this slot (added to the script, or never launched).
 * - after-writer: the saved result falls within the invalidation barrier of a writer.
 * - overlap: a changed or unverified plan must re-execute a concurrent window that contains a writer.
 * - unfinished: the saved call started and never recorded a result (stopped or crashed in flight).
 * - failed: the saved call ended with an error or was skipped; only successful results are reused.
 * - removed: the saved call had already been declared removed (the script reached it too late).
 */
export type RerunReason = 'changed' | 'input-changed' | 'new' | 'after-writer' | 'overlap' | 'unfinished' | 'failed' | 'removed';

export const RERUN_REASONS: readonly RerunReason[] = ['changed', 'input-changed', 'new', 'after-writer', 'overlap', 'unfinished', 'failed', 'removed'];

export interface RerunInfo {
  reason: RerunReason;
  /** Saved call this one corresponds to: same identity, or same slot for changed and input-changed. */
  previous?: JournalEntryRef;
  /** changed, input-changed: content fields that differ from the call saved at this slot. */
  changedFields?: string[];
  /** after-writer: the writer whose barrier invalidated the saved result. */
  barrier?: BarrierCause;
  /** An unfinished writer may have applied effects before its result could be stored. */
  effectsUncertain?: true;
}

/** The writer that set a barrier, and why it had to run (or "removed" for a writer gone from the script). */
export interface BarrierCause {
  reason: RerunReason;
  slot: string;
  label: string;
}

export interface JournalOutcome {
  status: 'ok' | 'skipped' | 'error';
  /** Value returned to the script (text or structured object); null when skipped or failed. */
  value: unknown;
  usage: Usage;
  attempts: number;
  /** Gaps actually reported for the live call, independent of a later executor's capabilities. */
  permissionGaps?: PermissionGap[];
  error?: { code?: string; message: string };
  harnessSession?: string;
  /**
   * The run stopped (aborted, failed, or the script returned) while the
   * call was in flight: the outcome is not a result. A FileJournal records
   * nothing, so a resume sees the call as unfinished.
   */
  interrupted?: boolean;
}

/** Why a run failed, as shown to the user. */
export interface JournalFailure {
  code?: string;
  message: string;
  /** 1-based line of the script, when the failure comes from it. */
  line?: number;
}

export interface JournalRunSummary {
  runId: string;
  status: 'completed' | 'failed' | 'aborted';
  /** Cause of a failed run. */
  error?: JournalFailure;
  /** Time spent in this execution of the run. */
  durationMs?: number;
  /** Scopes whose call order depended on response times (hand-written concurrency). */
  racyScopes: string[];
  /** An executor's stop could not be confirmed. */
  unconfirmed?: boolean;
  /** Child workflows that executed, with the hashes of file-backed sources. */
  childScripts?: JournalScriptDependency[];
  /**
   * Fingerprint of the execution context once the run is over, as `contextKey`
   * in JournalRunInfo. Agents may move it themselves (a commit changes the Git
   * revision): a resume compares its context with this one, the state the run
   * left behind.
   */
  contextKey?: string;
}
