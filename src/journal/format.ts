import { readFile } from 'node:fs/promises';
import { WorkflowError } from '../errors.js';
import type { RunStatus } from '../events/types.js';
import type { Usage } from '../executor/types.js';
import { RERUN_REASONS, type JournalCallContent, type RerunReason } from './types.js';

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

export interface GenerationLine {
  type: 'generation';
  format: string;
  runId: string;
  generation: number;
  workflow: string;
  scriptHash: string;
  /** Resumes only: the generation resumed and the number of calls available for reuse. */
  resumeOf?: { generation: number; entries: number };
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
  content: JournalCallContent;
}

export interface ResultLine {
  type: 'result';
  /** seq of the started line, in the same generation. */
  seq: number;
  key: string;
  status: 'ok' | 'skipped' | 'error';
  value: unknown;
  usage: Usage;
  attempts: number;
  error?: { code?: string; message: string };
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
  racyScopes: string[];
}

export type JournalLine = GenerationLine | RacyLine | StartedLine | ResultLine | HitLine | BarrierLine | RemovedLine | EndLine;

export interface StoredOutcome {
  status: 'ok' | 'skipped' | 'error';
  value: unknown;
  usage: Usage;
  attempts: number;
  error?: { code?: string; message: string };
}

/** A call that ran live in some generation, as available for reuse. */
export interface StoredCall {
  /** Generation in which the call actually ran. */
  generation: number;
  /** Start order within that generation. */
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
  content: JournalCallContent;
  /** Absent when the call never recorded a result (unfinished). */
  outcome?: StoredOutcome;
}

export interface JournalGenerationInfo {
  generation: number;
  workflow: string;
  scriptHash: string;
  /** Absent when the generation has no end line (still running, or crashed). */
  status?: RunStatus;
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
  hits: Set<number>;
  removed: Set<number>;
  barrier: number;
}

/**
 * Replays the generations. For each one, the calls still available after it
 * are: the saved calls it served, then the saved calls it never decided and
 * that sit before its final barrier (and were not run again), then the calls
 * it ran live, in start order.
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
      if (line.resumeOf && line.resumeOf.entries !== entries.length) {
        throw fail(`generation ${line.generation} saw ${line.resumeOf.entries} reusable calls, the journal gives ${entries.length}`);
      }
      const info: JournalGenerationInfo = {
        generation: line.generation,
        workflow: line.workflow,
        scriptHash: line.scriptHash,
        started: 0,
        reused: 0,
      };
      generations.push(info);
      gen = { info, previous: entries, started: [], liveKeys: new Set(), hits: new Set(), removed: new Set(), barrier: Number.POSITIVE_INFINITY };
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
        });
        gen.info.started++;
        break;
      }
      case 'result': {
        const call = gen.started[line.seq];
        if (!call || call.key !== line.key) throw fail(`result for a call that did not start (seq ${line.seq})`);
        if (call.outcome) throw fail(`second result for seq ${line.seq}`);
        call.outcome = {
          status: line.status,
          value: line.value,
          usage: line.usage,
          attempts: line.attempts,
          ...(line.error === undefined ? {} : { error: line.error }),
        };
        break;
      }
      case 'hit':
      case 'barrier':
      case 'removed': {
        const saved = gen.previous[line.rank];
        if (!saved || saved.key !== line.key) throw fail(`${line.type} line points at rank ${line.rank}, which is not call ${line.key}`);
        if (line.type === 'hit') {
          gen.hits.add(line.rank);
          gen.info.reused++;
        } else if (line.type === 'removed') gen.removed.add(line.rank);
        else gen.barrier = Math.min(gen.barrier, line.rank);
        break;
      }
      case 'end':
        gen.info.status = line.status;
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

function closeGeneration(gen: GenerationState): StoredCall[] {
  const carried = gen.previous.filter(
    (call, rank) => gen.hits.has(rank) || (rank < gen.barrier && !gen.removed.has(rank) && !gen.liveKeys.has(call.key)),
  );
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
      if (o['resumeOf'] !== undefined) {
        const r = object(o['resumeOf'], 'resumeOf');
        line.resumeOf = { generation: count(r, 'generation'), entries: count(r, 'entries') };
      }
      return line;
    }
    case 'racy':
      return { type: 'racy', path: string(o, 'path') };
    case 'started': {
      const content = object(o['content'], 'content');
      string(content, 'prompt');
      string(content, 'executor');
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
      if (o['error'] !== undefined) {
        const e = object(o['error'], 'error');
        line.error = { message: string(e, 'message'), ...(e['code'] === undefined ? {} : { code: string(e, 'code') }) };
      }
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
      return { type: 'end', status: status as RunStatus, racyScopes: scopes as string[] };
    }
    default:
      throw new Error(`unknown line type ${JSON.stringify(o['type'])}`);
  }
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
