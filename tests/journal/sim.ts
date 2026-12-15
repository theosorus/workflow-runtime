// Port of research/q3-journal/journal-sim.mjs onto the real runtime: same
// shapes, same edits, same latency and result functions, same "exposed
// reuse" oracle. The oracle reads the original journal file and a trace of
// the resumed run; it does not use the scheduler's internals.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { FakeExecutor } from '../../src/executor/fake.js';
import { FileJournal, type FileJournalOptions } from '../../src/journal/file-journal.js';
import type {
  Journal,
  JournalCall,
  JournalDecision,
  JournalOpenInfo,
  JournalOutcome,
  JournalRunInfo,
  JournalRunSummary,
  RerunInfo,
} from '../../src/journal/types.js';
import { runWorkflow, type RunResult } from '../../src/run.js';
import { META } from '../helpers.js';

const H = (s: string) => createHash('sha256').update(s).digest('hex');
/** Same as the simulation: 2 to 41 ms, a function of the seed and the prompt. */
export const latencyOf = (seed: number, prompt: string) => 2 + (parseInt(H(`${seed}:${prompt}`).slice(0, 4), 16) % 40);
/** Same as the simulation: the result is a function of the prompt only. */
export const resultOf = (prompt: string) => `R${H(prompt).slice(0, 8)}`;

/**
 * Script bodies of the simulation's shapes. `A(prompt, opts)` applies the
 * scenario's EDIT to the prompt (null removes the call), `RO` marks a
 * read-only agent (writes: false in the simulation).
 */
export const SHAPES = {
  'parallel 1 etape': `return await parallel(ITEMS.map((x) => () => A('audit ' + x, RO)))`,
  'pipeline 2 etapes': `return await pipeline(ITEMS, (x) => A('audit ' + x, RO), (r, x) => A('fix ' + x + ' ' + r))`,
  'pipeline 3 etapes': `return await pipeline(ITEMS,
    (x) => A('audit ' + x, RO),
    (r, x) => A('fix ' + x + ' ' + r),
    (r, x) => A('verify ' + x + ' ' + r, RO))`,
  'parallel de pipelines': `return await parallel(['front', 'back'].map((g) => () =>
    pipeline(ITEMS.slice(0, 3), (x) => A('scan ' + g + ' ' + x, RO), (r) => A('patch ' + g + ' ' + r))))`,
  "boucle jusqu'a sec": `const seen = new Set()
    let dry = 0
    for (let round = 0; dry < 2 && round < 8; round++) {
      const found = await parallel([0, 1, 2].map((f) => () => A('find round ' + round + ' finder ' + f, RO)))
      const fresh = found.filter((r) => r && parseInt(r[1], 16) % 2 === 0 && round < 4 && !seen.has(r))
      if (!fresh.length) { dry++; continue }
      dry = 0
      for (const r of fresh) seen.add(r)
      await pipeline(fresh, (r) => A('confirm ' + r, RO))
    }
    return [...seen]`,
  'concurrence a la main': `return await Promise.all(ITEMS.map(async (x) => A('fix ' + x + ' ' + (await A('audit ' + x, RO)))))`,
  'sequence lecteurs/ecrivains': `const plan = await A('plan migration', RO)
    const a = await A('migrate part 1 ' + plan)
    if (args && args.extra) await A('lint everything', args.extra === 'writer' ? {} : RO)
    const b = await A('review part 1 ' + a, RO)
    const c = await A('migrate part 2 ' + plan)
    return A('final check ' + b + ' ' + c, RO)`,
} as const;

export type ShapeName = keyof typeof SHAPES;

/** Edits of the simulation, as JS source of a function of the prompt. */
export const EDITS = {
  none: `(p) => p`,
  editReader: `(p) => (p === 'audit c' ? 'audit c (v2)' : p)`,
  reviewPart1: `(p) => (p.startsWith('review part 1') ? p + ' v2' : p)`,
  editFixC: `(p) => (p.startsWith('fix c') ? p + ' v2' : p)`,
  migratePart1: `(p) => (p.startsWith('migrate part 1') ? p + ' v2' : p)`,
  removeMigratePart1: `(p) => (p.startsWith('migrate part 1') ? null : p)`,
} as const;

export type EditName = keyof typeof EDITS;

export function shapeScript(shape: ShapeName, edit: EditName = 'none'): string {
  return `${META}
const RO = { dw: { permissions: { mode: 'read-only' } } }
const ITEMS = ['a', 'b', 'c', 'd', 'e', 'f']
const EDIT = ${EDITS[edit]}
const A = (p, o) => { const q = EDIT(p); return q === null ? null : agent(q, o) }
${SHAPES[shape]}`;
}

export function simExecutor(seed: number): FakeExecutor {
  return new FakeExecutor({ respond: (req) => ({ text: resultOf(req.prompt), latencyMs: latencyOf(seed, req.prompt) }) });
}

/** One agent() call of the resumed run, as the simulation's trace sees it. */
export interface TraceEntry {
  issued: number;
  call: JournalCall;
  kind?: 'hit' | 'live';
  served?: number;
  /** Hit: start order of the saved call in the original run. */
  sourceSeq?: number;
  rerun?: RerunInfo;
}

/**
 * Wraps a resuming FileJournal and records, on one clock, when each call is
 * issued and when each hit is served. As in the simulation, a hit is
 * "served" at the instant the scheduler decides it (the value reaches the
 * script a few microtasks later).
 */
export class TracingJournal implements Journal {
  readonly runId: string;
  readonly trace: TraceEntry[] = [];
  private clock = 0;
  private readonly inner: FileJournal;

  constructor(options: Omit<FileJournalOptions, 'observer'>) {
    this.inner = new FileJournal({
      ...options,
      observer: {
        hit: ({ callId }) => {
          const entry = this.trace.find((t) => t.call.callId === callId);
          if (entry) entry.served = this.clock++;
        },
      },
    });
    this.runId = this.inner.runId;
  }

  async open(run: JournalRunInfo): Promise<JournalOpenInfo | undefined> {
    return this.inner.open?.(run);
  }

  async begin(call: JournalCall): Promise<JournalDecision> {
    const entry: TraceEntry = { issued: this.clock++, call };
    this.trace.push(entry);
    const decision = await this.inner.begin(call);
    if (decision.kind === 'hit') {
      entry.kind = 'hit';
      entry.sourceSeq = decision.outcome.source?.seq ?? -1;
    } else {
      entry.kind = 'live';
      if (decision.rerun) entry.rerun = decision.rerun;
    }
    return decision;
  }

  start(call: JournalCall): Promise<void> {
    return this.inner.start ? this.inner.start(call) : Promise.resolve();
  }

  record(call: JournalCall, outcome: JournalOutcome): Promise<void> {
    return this.inner.record(call, outcome);
  }

  racy(path: string): void {
    this.inner.racy?.(path);
  }

  end(summary: JournalRunSummary): Promise<void> {
    return this.inner.end(summary);
  }
}

/** A call of the original run, read straight from the journal file. */
export interface OriginalEntry {
  seq: number;
  key: string;
  slot: string;
  path: string;
  canWrite: boolean;
  done: boolean;
}

export interface OriginalRun {
  entries: OriginalEntry[];
  racyScopes: Set<string>;
}

/** Reads generation 0 of a journal file without the runtime's parser. */
export async function readOriginal(file: string): Promise<OriginalRun> {
  const lines = (await readFile(file, 'utf8')).split('\n').filter((line) => line !== '');
  const entries: OriginalEntry[] = [];
  const racyScopes = new Set<string>();
  let generations = 0;
  for (const text of lines) {
    const line = JSON.parse(text) as Record<string, unknown>;
    if (line['type'] === 'generation') generations++;
    if (generations > 1) break;
    if (line['type'] === 'started') {
      entries.push({
        seq: line['seq'] as number,
        key: line['key'] as string,
        slot: line['slot'] as string,
        path: line['path'] as string,
        canWrite: line['canWrite'] as boolean,
        done: false,
      });
    } else if (line['type'] === 'result') {
      const entry = entries.find((e) => e.seq === line['seq']);
      if (entry) entry.done = true;
    } else if (line['type'] === 'racy') {
      racyScopes.add(line['path'] as string);
    } else if (line['type'] === 'end') {
      for (const path of line['racyScopes'] as string[]) racyScopes.add(path);
    }
  }
  return { entries, racyScopes };
}

/**
 * The simulation's oracle. A cached result is exposed if a writer that
 * started before it in the original run was not itself reused unchanged,
 * or if a new writer inserted before it (by slot) was issued before the
 * result was served.
 */
export function exposedHits(trace: TraceEntry[], original: OriginalRun): number {
  const byKey = new Map(original.entries.map((e) => [e.key, e]));
  const bySlot = new Map(original.entries.map((e) => [e.slot, e]));
  const hits = trace.filter((t) => t.kind === 'hit');
  const reused = new Set(hits.map((h) => h.sourceSeq));
  const oldWriters = original.entries.filter((e) => e.canWrite);
  const newWriters = trace
    .filter((t) => t.kind === 'live' && t.call.canWrite && !byKey.has(t.call.identity.key))
    .map((t) => ({
      issued: t.issued,
      cpSeq: original.racyScopes.has(t.call.path) ? null : (bySlot.get(t.call.slot)?.seq ?? null),
    }));
  let bad = 0;
  for (const h of hits) {
    const seq = h.sourceSeq as number;
    const served = h.served as number;
    const staleWriter = oldWriters.some((w) => w.seq < seq && !reused.has(w.seq));
    const insertedBefore = newWriters.some((n) => n.issued < served && (n.cpSeq === null || n.cpSeq < seq));
    if (staleWriter || insertedBefore) bad++;
  }
  return bad;
}

export interface Scenario {
  shape: ShapeName;
  edit?: EditName;
  extra?: 'writer' | 'reader';
  concurrency?: number;
}

export interface ScenarioOutcome {
  seed: number;
  original: RunResult;
  resumed: RunResult;
  /** A fresh run of the edited script: what the resume must return. */
  reference: unknown;
  trace: TraceEntry[];
  /** Agents run live by the resume. */
  live: number;
  exposed: number;
  /** Agents of the original run. */
  total: number;
}

/**
 * Original run (unedited script, no extra), then a resume with the edited
 * script and other response times (seed + 1000), as in the simulation.
 */
export async function runScenario(dir: string, scenario: Scenario, seed: number): Promise<ScenarioOutcome> {
  const runId = `sim_${seed}`;
  const concurrency = scenario.concurrency ?? 64;
  const original = await runWorkflow({
    script: shapeScript(scenario.shape),
    executors: [simExecutor(seed)],
    journal: new FileJournal({ dir, runId, sync: false }),
    concurrency,
  });
  const tracing = new TracingJournal({ dir, runId, resume: true, sync: false });
  const args = scenario.extra === undefined ? undefined : { extra: scenario.extra };
  const edited = shapeScript(scenario.shape, scenario.edit);
  const resumeExecutor = simExecutor(seed + 1000);
  const resumed = await runWorkflow({ script: edited, args, executors: [resumeExecutor], journal: tracing, concurrency });
  const reference = await runWorkflow({ script: edited, args, executors: [simExecutor(seed + 2000)], concurrency });
  const originalRun = await readOriginal(join(dir, runId, 'journal.jsonl'));
  return {
    seed,
    original,
    resumed,
    reference: reference.result,
    trace: tracing.trace,
    live: resumeExecutor.calls.length,
    exposed: exposedHits(tracing.trace, originalRun),
    total: original.agents.length,
  };
}

/** Pseudo-random timings: seeds 1..count, as the simulation's 30 trials. */
export function seeds(count: number): number[] {
  return Array.from({ length: count }, (_, i) => i + 1);
}
