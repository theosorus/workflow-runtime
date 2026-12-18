import { readFile } from 'node:fs/promises';
import { WorkflowError, type Diagnostic } from '../errors.js';
import { isLanguage, isMessageOrigin, isMessageParams } from '../i18n.js';
import type { RunStatus } from '../events/types.js';
import { isGap, type PermissionGap } from '../executor/permissions.js';
import type { Usage } from '../executor/types.js';
import { RERUN_REASONS, type JournalCallContent, type JournalDiscard, type JournalFailure, type JournalScriptDependency, type RerunReason } from './types.js';

/**
 * On-disk journal, format "dw-journal/1": one JSON object per line, append
 * only, in <journalDir>/<runId>/journal.jsonl.
 *
 * A file holds one or more generations: the original run (generation 0),
 * then one per resume of the same run id. Each generation starts with a
 * `generation` header; the lines after it belong to it. Ranks in `hit`,
 * `barrier` and `removed` lines index the calls that were available for
 * reuse when that generation started (the fold of the previous ones).
 */
export const JOURNAL_FORMAT = 'dw-journal/1';
export const JOURNAL_FILE = 'journal.jsonl';
export const JOURNAL_BACKUP = 'journal.jsonl.bak';
export const INTERVAL_REPLAY = 'intervals/1';

export interface GenerationLine {
  type: 'generation';
  format: string;
  runId: string;
  executionId?: string;
  simulated?: true;
  generation: number;
  workflow: string;
  scriptHash: string;
  contextKey?: string;
  planKey?: string;
  /** Legacy generations carried prior hits even after a later barrier crossed them. */
  replayPolicy?: typeof INTERVAL_REPLAY;
  /** Resumes only: the generation resumed and the number of calls available for reuse. */
  resumeOf?: { generation: number; entries: number; discarded?: JournalDiscard };
}

/** A scope whose call order depended on response times. */
export interface RacyLine {
  type: 'racy';
  path: string;
}

/** A live call launched its executor. Written (and synced) before the launch. */
export interface StartedLine {
  type: 'started';
  /** Start order within the generation, from 0. */
  seq: number;
  callId: string;
  key: string;
  path: string;
  slot: string;
  contentHash: string;
  occurrence: number;
  canWrite: boolean;
  label: string;
  phase?: string;
  worktreePath?: string;
  content: JournalCallContent;
}

export interface ResultLine extends StoredOutcome {
  type: 'result';
  /** seq of the started line, in the same generation. */
  seq: number;
  key: string;
}

/** A saved call was served from the journal. */
export interface HitLine {
  type: 'hit';
  rank: number;
  key: string;
  callId: string;
}

/** Saved calls at this rank or later are no longer valid (D15), unless already served. */
export interface BarrierLine {
  type: 'barrier';
  rank: number;
  key: string;
  reason: RerunReason;
  slot: string;
  label: string;
}

/** A saved call was declared removed from the script (nothing could progress without deciding it). */
export interface RemovedLine {
  type: 'removed';
  rank: number;
  key: string;
}

export interface EndLine {
  type: 'end';
  status: RunStatus;
  /** Cause of a failed run. Absent from journals written before 2026-12-17. */
  error?: JournalFailure;
  durationMs?: number;
  racyScopes: string[];
  unconfirmed?: boolean;
  childScripts?: JournalScriptDependency[];
  /** Execution context the run left behind (its agents may have committed). */
  contextKey?: string;
}

export type JournalLine = GenerationLine | RacyLine | StartedLine | ResultLine | HitLine | BarrierLine | RemovedLine | EndLine;

export interface StoredOutcome {
  permissionGaps?: PermissionGap[];
  status: 'ok' | 'skipped' | 'error';
  value: unknown;
  usage: Usage;
  attempts: number;
  error?: Diagnostic;
  harnessSession?: string;
}

/** A call that ran live in some generation, as available for reuse. */
export interface StoredCall {
  /** Generation in which the call actually ran. */
  generation: number;
  /** Start order within that generation. */
  seq: number;
  /** Positions in the append-only file. A missing result leaves the end unconfirmed. */
  startLine: number;
  resultLine?: number;
  /** Most recent delivery of this result, including a cache hit in a later generation. */
  replayLine: number;
  callId: string;
  key: string;
  path: string;
  slot: string;
  contentHash: string;
  occurrence: number;
  canWrite: boolean;
  label: string;
  phase?: string;
  worktreePath?: string;
  content: JournalCallContent;
  /** Absent when the call never recorded a result (unfinished). */
  outcome?: StoredOutcome;
}

export interface JournalGenerationInfo {
  generation: number;
  executionId?: string;
  simulated?: true;
  workflow: string;
  scriptHash: string;
  contextKey?: string;
  /** Context when the generation ended. A resume compares its own context with it, or with contextKey without it. */
  endContextKey?: string;
  planKey?: string;
  /** Absent when the generation has no end line (still running, or crashed). */
  status?: RunStatus;
  /** Why the generation failed, when its end line says so. */
  failure?: JournalFailure;
  durationMs?: number;
  unconfirmed?: boolean;
  childScripts?: JournalScriptDependency[];
  discarded?: JournalDiscard;
  /** Calls launched live in this generation. */
  started: number;
  /** Saved calls served from the journal in this generation. */
  reused: number;
}

export interface JournalState {
  /** Undefined only for a journal without any complete line (a crash before the first header was written). */
  runId: string | undefined;
  generations: JournalGenerationInfo[];
  /**
   * Calls available for reuse by the next generation, in effect order: the
   * index is the rank D15 serves them by. Calls that ran in an earlier
   * generation come before the calls of a later one.
   */
  entries: StoredCall[];
  racyScopes: string[];
  /** Bytes of the file made of complete, valid lines. */
  validLength: number;
  /** Size of the file that was read. */
  size: number;
}

const NEWLINE = 0x0a;

/**
 * Parses a journal file. A last line that is incomplete (no newline) or
 * does not parse is ignored: it is what a crash during a write leaves. Any
 * other invalid line makes the journal unusable (JOURNAL_FORMAT).
 */
export function parseJournal(data: Buffer | string, expectedRunId?: string): JournalState {
  const buffer = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  const raw: { text: string; end: number }[] = [];
  let start = 0;
  for (let i = 0; i < buffer.length; i++) {
    if (buffer[i] !== NEWLINE) continue;
    raw.push({ text: buffer.toString('utf8', start, i), end: i + 1 });
    start = i + 1;
  }
  // Bytes after the last newline are a line whose write never completed.
  let validLength = start;
  const lines: { line: JournalLine; number: number }[] = [];
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i] as { text: string; end: number };
    let value: unknown;
    try {
      value = JSON.parse(entry.text) as unknown;
    } catch (error) {
      if (entry.end === buffer.length) {
        validLength = i === 0 ? 0 : (raw[i - 1] as { end: number }).end;
        break;
      }
      throw formatError(`line ${i + 1}: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      lines.push({ line: validateLine(value), number: i + 1 });
    } catch (error) {
      throw formatError(`line ${i + 1}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { ...fold(lines, expectedRunId), validLength, size: buffer.length };
}

export async function readJournal(path: string, expectedRunId?: string): Promise<JournalState> {
  let data: Buffer;
  try {
    data = await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new WorkflowError('JOURNAL_NOT_FOUND', `no journal at ${path}`, { cause: error });
    }
    throw new WorkflowError('JOURNAL_IO', `cannot read the journal ${path}: ${(error as Error).message}`, { cause: error });
  }
  return parseJournal(data, expectedRunId);
}

interface GenerationState {
  info: JournalGenerationInfo;
  /** Calls available when the generation started. */
  previous: StoredCall[];
  started: StoredCall[];
  liveKeys: Set<string>;
  hits: Map<number, number>;
  removed: Set<number>;
  barrier: number;
  discardInvalidatedHits: boolean;
}

/**
 * Replays the generations. Effect order always follows the original start
 * order, while replayLine tracks the last actual availability of an output.
 * Legacy generations preserve their previous fold so later recorded ranks
 * still point at the original entries.
 */
function fold(lines: { line: JournalLine; number: number }[], expectedRunId: string | undefined): Omit<JournalState, 'validLength' | 'size'> {
  let entries: StoredCall[] = [];
  const racy = new Set<string>();
  const generations: JournalGenerationInfo[] = [];
  let runId: string | undefined;
  let gen: GenerationState | undefined;

  for (const { line, number } of lines) {
    const fail = (message: string) => formatError(`line ${number}: ${message}`);
    if (line.type === 'generation') {
      if (line.format !== JOURNAL_FORMAT) throw fail(`unsupported journal format "${line.format}" (this runtime reads ${JOURNAL_FORMAT})`);
      if (gen) entries = closeGeneration(gen);
      if (line.generation !== generations.length) throw fail(`generation ${line.generation} found where ${generations.length} was expected`);
      runId ??= line.runId;
      if (line.runId !== runId) throw fail(`run id "${line.runId}" differs from "${runId}"`);
      const prior = generations.at(-1);
      const contextChanged = prior !== undefined && line.contextKey !== undefined && line.contextKey !== resumeReference(prior);
      if (contextChanged && !line.resumeOf?.discarded) throw fail('context changed without discarding its earlier results');
      if (line.resumeOf?.discarded) {
        if (!contextChanged || line.resumeOf.discarded.entries !== entries.length || line.resumeOf.entries !== 0) {
          throw fail('inconsistent context discard');
        }
        entries = [];
        racy.clear();
      }
      if (line.resumeOf && line.resumeOf.entries !== entries.length) {
        throw fail(`generation ${line.generation} saw ${line.resumeOf.entries} reusable calls, the journal gives ${entries.length}`);
      }
      const info: JournalGenerationInfo = {
        generation: line.generation,
        ...(line.executionId === undefined ? {} : { executionId: line.executionId }),
        ...(line.simulated === undefined ? {} : { simulated: line.simulated }),
        workflow: line.workflow,
        scriptHash: line.scriptHash,
        ...(line.contextKey === undefined ? {} : { contextKey: line.contextKey }),
        ...(line.planKey === undefined ? {} : { planKey: line.planKey }),
        ...(line.resumeOf?.discarded === undefined ? {} : { discarded: line.resumeOf.discarded }),
        started: 0,
        reused: 0,
      };
      generations.push(info);
      gen = {
        info, previous: entries, started: [], liveKeys: new Set(), hits: new Map(), removed: new Set(),
        barrier: Number.POSITIVE_INFINITY,
        discardInvalidatedHits: line.replayPolicy === INTERVAL_REPLAY,
      };
      continue;
    }
    if (!gen) throw fail(`the journal must start with a "generation" line`);
    switch (line.type) {
      case 'racy':
        racy.add(line.path);
        break;
      case 'started': {
        if (line.seq !== gen.started.length) throw fail(`started seq ${line.seq} found where ${gen.started.length} was expected`);
        if (gen.liveKeys.has(line.key)) throw fail(`call ${line.key} started twice in one generation`);
        gen.liveKeys.add(line.key);
        gen.started.push({
          generation: gen.info.generation,
          seq: line.seq,
          startLine: number,
          replayLine: number,
          callId: line.callId,
          key: line.key,
          path: line.path,
          slot: line.slot,
          contentHash: line.contentHash,
          occurrence: line.occurrence,
          canWrite: line.canWrite,
          label: line.label,
          content: line.content,
          ...(line.phase === undefined ? {} : { phase: line.phase }),
          ...(line.worktreePath === undefined ? {} : { worktreePath: line.worktreePath }),
        });
        gen.info.started++;
        break;
      }
      case 'result': {
        const call = gen.started[line.seq];
        if (!call || call.key !== line.key) throw fail(`result for a call that did not start (seq ${line.seq})`);
        if (call.outcome) throw fail(`second result for seq ${line.seq}`);
        call.resultLine = number;
        call.replayLine = number;
        call.outcome = {
          status: line.status,
          value: line.value,
          usage: line.usage,
          attempts: line.attempts,
          ...(line.permissionGaps === undefined ? {} : { permissionGaps: line.permissionGaps }),
          ...(line.error === undefined ? {} : { error: line.error }),
          ...(line.harnessSession === undefined ? {} : { harnessSession: line.harnessSession }),
        };
        break;
      }
      case 'hit':
      case 'barrier':
      case 'removed': {
        const saved = gen.previous[line.rank];
        if (!saved || saved.key !== line.key) throw fail(`${line.type} line points at rank ${line.rank}, which is not call ${line.key}`);
        if (line.type === 'hit') {
          gen.hits.set(line.rank, number);
          gen.info.reused++;
        } else if (line.type === 'removed') gen.removed.add(line.rank);
        else gen.barrier = Math.min(gen.barrier, line.rank);
        break;
      }
      case 'end':
        gen.info.status = line.status;
        if (line.error !== undefined) gen.info.failure = line.error;
        if (line.durationMs !== undefined) gen.info.durationMs = line.durationMs;
        if (line.unconfirmed !== undefined) gen.info.unconfirmed = line.unconfirmed;
        if (line.childScripts !== undefined) gen.info.childScripts = line.childScripts;
        if (line.contextKey !== undefined) gen.info.endContextKey = line.contextKey;
        for (const path of line.racyScopes) racy.add(path);
        break;
    }
  }
  if (gen) entries = closeGeneration(gen);
  if (expectedRunId !== undefined && runId !== undefined && runId !== expectedRunId) {
    throw formatError(`the journal belongs to run "${runId}", not "${expectedRunId}"`);
  }
  return { runId, generations, entries, racyScopes: [...racy] };
}

/**
 * Context a resume of this generation must match: the one the generation
 * left behind when it recorded it, otherwise the one it started from.
 */
export function resumeReference(generation: JournalGenerationInfo): string | undefined {
  return generation.endContextKey ?? generation.contextKey;
}

function closeGeneration(gen: GenerationState): StoredCall[] {
  const carried: StoredCall[] = [];
  for (const [rank, call] of gen.previous.entries()) {
    const hitLine = gen.hits.get(rank);
    if (hitLine !== undefined && (rank < gen.barrier || !gen.discardInvalidatedHits)) {
      carried.push({ ...call, replayLine: hitLine });
    } else if (rank < gen.barrier && !gen.removed.has(rank) && !gen.liveKeys.has(call.key) &&
        (!gen.discardInvalidatedHits || gen.info.status !== 'completed')) {
      carried.push(call);
    }
  }
  return [...carried, ...gen.started];
}

function formatError(message: string): WorkflowError {
  return new WorkflowError('JOURNAL_FORMAT', `invalid journal: ${message}`);
}

// ---- line validation ----

const STATUSES: readonly string[] = ['ok', 'skipped', 'error'];
const RUN_STATUSES: readonly string[] = ['completed', 'failed', 'aborted'];

type Obj = Record<string, unknown>;

function validateLine(value: unknown): JournalLine {
  const o = object(value, 'line');
  switch (o['type']) {
    case 'generation': {
      const line: GenerationLine = {
        type: 'generation',
        format: string(o, 'format'),
        runId: string(o, 'runId'),
        generation: count(o, 'generation'),
        workflow: string(o, 'workflow'),
        scriptHash: string(o, 'scriptHash'),
      };
      if (o['contextKey'] !== undefined) line.contextKey = string(o, 'contextKey');
      if (o['planKey'] !== undefined) line.planKey = string(o, 'planKey');
      if (o['executionId'] !== undefined) line.executionId = string(o, 'executionId');
      if (o['simulated'] !== undefined) {
        if (o['simulated'] !== true) throw formatError('invalid simulated generation');
        line.simulated = true;
      }
      if (o['replayPolicy'] !== undefined) {
        if (o['replayPolicy'] !== INTERVAL_REPLAY) throw new Error('unsupported journal replay policy');
        line.replayPolicy = INTERVAL_REPLAY;
      }
      if (o['resumeOf'] !== undefined) {
        const r = object(o['resumeOf'], 'resumeOf');
        line.resumeOf = { generation: count(r, 'generation'), entries: count(r, 'entries') };
        if (r['discarded'] !== undefined) {
          const discard = object(r['discarded'], 'resumeOf.discarded');
          if (discard['reason'] !== 'context-changed') throw formatError('invalid context discard reason');
          line.resumeOf.discarded = { reason: 'context-changed', entries: count(discard, 'entries') };
        }
      }
      return line;
    }
    case 'racy':
      return { type: 'racy', path: string(o, 'path') };
    case 'started': {
      const content = object(o['content'], 'content');
      string(content, 'prompt');
      string(content, 'executor');
      if (content['requestedExecutor'] !== undefined) string(content, 'requestedExecutor');
      if (content['simulatedLabel'] !== undefined) string(content, 'simulatedLabel');
      string(content, 'protocolVersion');
      object(content['permissions'], 'content.permissions');
      const line: StartedLine = {
        type: 'started',
        seq: count(o, 'seq'),
        callId: string(o, 'callId'),
        key: string(o, 'key'),
        path: string(o, 'path'),
        slot: string(o, 'slot'),
        contentHash: string(o, 'contentHash'),
        occurrence: count(o, 'occurrence'),
        canWrite: boolean(o, 'canWrite'),
        label: string(o, 'label'),
        content: content as unknown as JournalCallContent,
      };
      if (o['phase'] !== undefined) line.phase = string(o, 'phase');
      if (o['worktreePath'] !== undefined) line.worktreePath = string(o, 'worktreePath');
      return line;
    }
    case 'result': {
      const status = o['status'];
      if (typeof status !== 'string' || !STATUSES.includes(status)) throw new Error('result.status is invalid');
      if (!('value' in o)) throw new Error('result.value is missing');
      const usage = object(o['usage'], 'usage');
      for (const key of ['input', 'output', 'cacheRead', 'cacheWrite']) number(usage, key);
      const line: ResultLine = {
        type: 'result',
        seq: count(o, 'seq'),
        key: string(o, 'key'),
        status: status as ResultLine['status'],
        value: o['value'],
        usage: usage as unknown as Usage,
        attempts: count(o, 'attempts'),
      };
      if (o['permissionGaps'] !== undefined) {
        const gaps = o['permissionGaps'];
        if (!Array.isArray(gaps) || !gaps.every(isGap)) throw new Error('result.permissionGaps is invalid');
        line.permissionGaps = gaps;
      }
      if (o['error'] !== undefined) {
        const e = object(o['error'], 'error');
        line.error = diagnostic(e);
      }
      if (o['harnessSession'] !== undefined) line.harnessSession = string(o, 'harnessSession');
      return line;
    }
    case 'hit':
      return { type: 'hit', rank: count(o, 'rank'), key: string(o, 'key'), callId: string(o, 'callId') };
    case 'barrier': {
      const reason = o['reason'];
      if (typeof reason !== 'string' || !(RERUN_REASONS as readonly string[]).includes(reason)) throw new Error('barrier.reason is invalid');
      return {
        type: 'barrier',
        rank: count(o, 'rank'),
        key: string(o, 'key'),
        reason: reason as RerunReason,
        slot: string(o, 'slot'),
        label: string(o, 'label'),
      };
    }
    case 'removed':
      return { type: 'removed', rank: count(o, 'rank'), key: string(o, 'key') };
    case 'end': {
      const status = o['status'];
      if (typeof status !== 'string' || !RUN_STATUSES.includes(status)) throw new Error('end.status is invalid');
      const scopes = o['racyScopes'];
      if (!Array.isArray(scopes) || !scopes.every((p) => typeof p === 'string')) throw new Error('end.racyScopes is invalid');
      const unconfirmed = o['unconfirmed'];
      if (unconfirmed !== undefined && typeof unconfirmed !== 'boolean') throw new Error('end.unconfirmed must be a boolean');
      const line: EndLine = { type: 'end', status: status as RunStatus, racyScopes: scopes as string[], ...(unconfirmed === undefined ? {} : { unconfirmed }) };
      if (o['childScripts'] !== undefined) {
        if (!Array.isArray(o['childScripts'])) throw new Error('end.childScripts must be an array');
        line.childScripts = o['childScripts'].map((item: unknown) => {
          const file = object(item, 'end.childScripts item');
          return { path: string(file, 'path'), hash: string(file, 'hash') };
        });
      }
      if (o['contextKey'] !== undefined) line.contextKey = string(o, 'contextKey');
      if (o['durationMs'] !== undefined) line.durationMs = number(o, 'durationMs');
      if (o['error'] !== undefined) {
        const e = object(o['error'], 'end.error');
        line.error = {
          ...diagnostic(e),
          ...(e['line'] === undefined ? {} : { line: count(e, 'line') }),
        };
      }
      return line;
    }
    default:
      throw new Error(`unknown line type ${JSON.stringify(o['type'])}`);
  }
}

function diagnostic(o: Obj): Diagnostic {
  const origin = o['origin'];
  const locale = o['locale'];
  const params = o['params'];
  if (origin !== undefined && !isMessageOrigin(origin)) throw new Error('diagnostic.origin is invalid');
  if (locale !== undefined && !isLanguage(locale)) throw new Error('diagnostic.locale is invalid');
  if (params !== undefined && !isMessageParams(params)) throw new Error('diagnostic.params is invalid');
  return {
    message: string(o, 'message'),
    ...(o['code'] === undefined ? {} : { code: string(o, 'code') }),
    ...(o['localizedMessage'] === undefined ? {} : { localizedMessage: string(o, 'localizedMessage') }),
    ...(o['messageKey'] === undefined ? {} : { messageKey: string(o, 'messageKey') }),
    ...(params === undefined ? {} : { params }),
    ...(origin === undefined ? {} : { origin }),
    ...(locale === undefined ? {} : { locale }),
  };
}

function object(value: unknown, name: string): Obj {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${name} must be an object`);
  return value as Obj;
}

function string(o: Obj, key: string): string {
  const value = o[key];
  if (typeof value !== 'string') throw new Error(`${key} must be a string`);
  return value;
}

function boolean(o: Obj, key: string): boolean {
  const value = o[key];
  if (typeof value !== 'boolean') throw new Error(`${key} must be a boolean`);
  return value;
}

function number(o: Obj, key: string): number {
  const value = o[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${key} must be a number`);
  return value;
}

function count(o: Obj, key: string): number {
  const value = number(o, key);
  if (!Number.isInteger(value) || value < 0) throw new Error(`${key} must be a non-negative integer`);
  return value;
}
