import { canonicalJson } from '../runtime/hash.js';
import type { StoredCall } from './format.js';
import type {
  BarrierCause,
  JournalCall,
  JournalCallContent,
  JournalDecision,
  JournalEntryRef,
  JournalRunProbe,
  RerunInfo,
  RerunReason,
} from './types.js';

/** Where the scheduler reports what the journal file must remember. */
export interface SchedulerSink {
  hit(rank: number, saved: StoredCall, call: JournalCall): void;
  barrier(rank: number, saved: StoredCall, cause: BarrierCause): void;
  removed(rank: number, saved: StoredCall): void;
}

const CONTENT_FIELDS: readonly (keyof JournalCallContent)[] = [
  'prompt',
  'executor',
  'protocolVersion',
  'model',
  'effort',
  'schema',
  'isolation',
  'agentType',
  'permissions',
];

/**
 * D15 on resume, with execution intervals and stable plan fingerprints.
 *
 * - identity: scope path + content hash + occurrence (computed by agent());
 * - saved results follow their last recorded availability order. A hit
 *   waits until every saved writer that could have affected it is matched;
 * - a writer that must run (changed, new, unfinished, failed, removed) sets
 *   a barrier at its original position, moved back to include earlier calls
 *   that could have overlapped the writer. A changed or added writer takes
 *   the position of the call saved at its slot, or the earliest undecided
 *   one when the slot order depended on timing;
 * - an edited or unverifiable plan reruns from the first concurrent write
 *   window. Earlier results may otherwise rely on writers whose decisions
 *   cannot be known until those results are delivered;
 * - when nothing runs and a saved result waits, the call blocking it is
 *   declared removed (with a barrier if it could write).
 *
 * `entries` are the saved calls in effect order: their index is their rank
 * (the "seq" of the simulation).
 */
export class ResumeScheduler {
  private readonly decided: boolean[];
  private readonly matched = new Set<number>();
  private readonly serviceOrder: number[];
  private readonly writerRanks: number[];
  private readonly writerFrontiers: number[];
  private initialBarrier: number | undefined;
  private nextResult = 0;
  /** Every rank below it is decided. */
  private firstOpen = 0;
  private barrier = Number.POSITIVE_INFINITY;
  private barrierCause: BarrierCause | undefined;
  private waiters: Array<() => void> = [];
  private armed = false;
  private closed = false;
  private readonly byKey = new Map<string, number>();
  private readonly bySlot = new Map<string, number>();
  private readonly racy: Set<string>;
  private readonly detachIdle: (() => void) | undefined;

  constructor(
    private readonly entries: readonly StoredCall[],
    racyScopes: Iterable<string>,
    private readonly sink: SchedulerSink,
    private readonly probe?: JournalRunProbe,
    samePlan = false,
  ) {
    entries.forEach((saved, rank) => {
      this.byKey.set(saved.key, rank);
      // Later generations come later: the most recent call at a slot wins.
      this.bySlot.set(saved.slot, rank);
    });
    this.decided = entries.map(() => false);
    this.serviceOrder = entries.map((_, rank) => rank).sort((left, right) => {
      const a = entries[left] as StoredCall;
      const b = entries[right] as StoredCall;
      return a.replayLine - b.replayLine;
    });
    this.writerRanks = entries.flatMap((saved, rank) => saved.canWrite ? [rank] : []);
    this.writerFrontiers = entries.map((saved, rank) => {
      // A later writer may already have affected this result before the
      // result was recorded. Across generations nothing physically overlaps.
      let frontier = rank;
      for (const writerRank of this.writerRanks) {
        if (writerRank <= rank) continue;
        const writer = entries[writerRank] as StoredCall;
        if (writer.generation !== saved.generation || writer.startLine >= (saved.resultLine ?? Infinity)) break;
        frontier = writerRank;
      }
      return frontier;
    });
    this.initialBarrier = this.writerRanks.find((rank) => {
      const writer = entries[rank] as StoredCall;
      if (samePlan && isReusable(writer)) return false;
      return entries.some((call, index) => index !== rank && call.generation === writer.generation &&
        call.startLine < (writer.resultLine ?? Infinity) && writer.startLine < (call.resultLine ?? Infinity));
    });
    this.racy = new Set(racyScopes);
    this.detachIdle = probe?.onIdle(() => this.arm());
  }

  /** Current barrier rank (Infinity when none). For inspection and tests. */
  get barrierRank(): number {
    return this.barrier;
  }

  async decide(call: JournalCall): Promise<JournalDecision> {
    if (this.closed) return { kind: 'live' };
    if (this.initialBarrier !== undefined) {
      const initial = this.initialBarrier;
      const source = this.entries[initial] as StoredCall;
      const reason = source.outcome === undefined ? 'unfinished' : isReusable(source) ? 'overlap' : 'failed';
      this.initialBarrier = undefined;
      this.lowerBarrier(initial, { reason, slot: source.slot, label: source.label });
    }
    const rank = this.byKey.get(call.identity.key);
    const saved = rank === undefined ? undefined : this.entries[rank];

    if (rank !== undefined && saved && !this.decided[rank]) {
      if (isReusable(saved) && call.canWrite === saved.canWrite) {
        this.matched.add(rank);
        this.wake();
        return this.serveInOrder(rank, saved, call);
      }
      // An executor may change its guarantees without changing the content key.
      const reason: RerunReason = !saved.outcome ? 'unfinished' : isReusable(saved) ? 'changed' : 'failed';
      if (call.canWrite || saved.canWrite) this.lowerBarrier(rank, { reason, slot: call.slot, label: call.label });
      this.markDecided(rank);
      return {
        kind: 'live',
        rerun: {
          reason,
          previous: ref(saved),
          ...(reason === 'changed' ? { changedFields: ['canWrite'] } : {}),
          ...uncertain(saved),
        },
      };
    }

    if (saved) {
      // Its saved call was declared removed before the script reached it:
      // it lands as early as anything still undecided.
      if (call.canWrite || saved.canWrite) this.lowerBarrier(this.earliestOpen(), { reason: 'removed', slot: call.slot, label: call.label });
      return { kind: 'live', rerun: { reason: 'removed', previous: ref(saved), ...uncertain(saved) }, ...previousOf(saved) };
    }

    // No saved call has this identity: changed, fed a new input, or new.
    const slotRank = this.bySlot.get(call.slot);
    const counterpart = slotRank === undefined ? undefined : this.entries[slotRank];
    let rerun: RerunInfo;
    if (counterpart) {
      const changedFields = diffContent(counterpart.content, call.content);
      const onlyPrompt = changedFields.length === 1 && changedFields[0] === 'prompt';
      rerun = { reason: call.freshInputs && onlyPrompt ? 'input-changed' : 'changed', previous: ref(counterpart), changedFields, ...uncertain(counterpart) };
    } else {
      rerun = { reason: 'new' };
    }
    if (call.canWrite || counterpart?.canWrite) {
      // The new writer lands where its slot stood in the original run, or as
      // early as anything still undecided when that order is not reliable.
      const position = slotRank !== undefined && !this.untrusted(call.path) ? slotRank : this.earliestOpen();
      this.lowerBarrier(position, { reason: rerun.reason, slot: call.slot, label: call.label });
    }
    return { kind: 'live', rerun, ...(counterpart ? previousOf(counterpart) : {}) };
  }

  /** A scope of the resumed run turned out to depend on timing: its slots no longer locate calls. */
  noteRacy(path: string): void {
    this.racy.add(path);
  }

  /** End of the run: waiting calls stop waiting and run live (the run is stopped anyway). */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.detachIdle?.();
    this.wake();
  }

  /** Checks, once the current tick is over, whether the run is stuck on an undecided saved call. */
  arm(): void {
    if (this.armed || this.closed) return;
    this.armed = true;
    setImmediate(() => {
      this.armed = false;
      this.checkQuiescence();
    });
  }

  private checkQuiescence(): void {
    if (this.closed || this.waiters.length === 0) return;
    if (this.probe?.busy()) return; // re-armed when the run becomes idle
    const next = this.nextUndecidedResult();
    if (next === undefined) return;
    const rank = this.matched.has(next) ? this.missingWriter(next) : next;
    if (rank === undefined) return;
    const saved = this.entries[rank];
    if (!saved) return;
    // Nothing can progress: the earliest undecided saved call will never
    // come back. It was removed from the script, or is unreachable now.
    if (saved.canWrite) this.lowerBarrier(rank, { reason: 'removed', slot: saved.slot, label: saved.label });
    this.sink.removed(rank, saved);
    this.markDecided(rank);
  }

  /**
   * A reusable result is served once prior results and possible writers have
   * been accounted for. Matching a writer need not deliver its result yet:
   * mutually overlapping calls can finish in their original order.
   */
  private async serveInOrder(rank: number, saved: StoredCall, call: JournalCall): Promise<JournalDecision> {
    for (;;) {
      // The run is over: the call will not run anyway, and no reason applies.
      if (this.closed) return { kind: 'live' };
      if (rank >= this.barrier) {
        // At or past a barrier, possibly lowered while this call waited.
        const rerun: RerunInfo = { reason: 'after-writer', previous: ref(saved), ...(this.barrierCause ? { barrier: this.barrierCause } : {}), ...uncertain(saved) };
        if (call.canWrite || saved.canWrite) this.lowerBarrier(rank, { reason: 'after-writer', slot: call.slot, label: call.label });
        this.markDecided(rank);
        return { kind: 'live', rerun, ...previousOf(saved) };
      }
      if (this.nextUndecidedResult() === rank && this.missingWriter(rank) === undefined) {
        this.markDecided(rank);
        this.sink.hit(rank, saved, call);
        const outcome = saved.outcome as NonNullable<StoredCall['outcome']>;
        return { kind: 'hit', outcome: {
          value: outcome.value,
          usage: outcome.usage,
          source: ref(saved),
          ...(outcome.permissionGaps === undefined ? {} : { permissionGaps: outcome.permissionGaps }),
        } };
      }
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
        this.arm();
      });
    }
  }

  private lowerBarrier(rank: number, cause: BarrierCause): void {
    const source = this.entries[rank];
    if (!source) return;
    // A writer started before every overlapping result finished. Move the
    // cutoff back through any earlier writer that would also have to rerun.
    let affected = rank;
    let startLine = source.startLine;
    for (let previous = rank - 1; previous >= 0; previous--) {
      const saved = this.entries[previous] as StoredCall;
      if (saved.generation !== source.generation) break;
      if ((saved.resultLine ?? Infinity) <= startLine) continue;
      affected = previous;
      if (saved.canWrite) startLine = saved.startLine;
    }
    if (affected >= this.barrier) return;
    this.barrier = affected;
    this.barrierCause = cause;
    this.sink.barrier(affected, this.entries[affected] as StoredCall, cause);
    this.wake();
  }

  private markDecided(rank: number): void {
    this.decided[rank] = true;
    this.wake();
  }

  /** Lowest undecided rank, or entries.length when every saved call is decided. */
  private earliestOpen(): number {
    while (this.firstOpen < this.decided.length && this.decided[this.firstOpen]) this.firstOpen++;
    return this.firstOpen;
  }

  private nextUndecidedResult(): number | undefined {
    while (this.nextResult < this.serviceOrder.length) {
      const rank = this.serviceOrder[this.nextResult] as number;
      if (!this.decided[rank]) return rank;
      this.nextResult++;
    }
    return undefined;
  }

  private missingWriter(rank: number): number | undefined {
    const frontier = this.writerFrontiers[rank] as number;
    for (const writer of this.writerRanks) {
      if (writer > frontier) break;
      if (!this.matched.has(writer) && !this.decided[writer]) return writer;
    }
    return undefined;
  }

  private wake(): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const resolve of waiters) resolve();
  }

  /**
   * Slots are positions in program order. In a scope whose order depended on
   * response times, or below one (the ids of its parallel(), pipeline() and
   * workflow() calls may then swap), they say nothing about the original
   * chronology.
   */
  private untrusted(path: string): boolean {
    for (const racy of this.racy) {
      if (racy === '' || path === racy || path.startsWith(`${racy}/`) || path.startsWith(`${racy}.`)) return true;
    }
    return false;
  }
}

/** Only successful results are reused; failed, skipped and unfinished calls run again. */
function isReusable(saved: StoredCall): boolean {
  return saved.outcome?.status === 'ok';
}

function uncertain(saved: StoredCall): { effectsUncertain?: true } {
  return saved.canWrite && saved.outcome === undefined ? { effectsUncertain: true } : {};
}

function previousOf(saved: StoredCall): { previous?: { value: unknown } } {
  return isReusable(saved) ? { previous: { value: (saved.outcome as NonNullable<StoredCall['outcome']>).value } } : {};
}

function ref(saved: StoredCall): JournalEntryRef {
  return { generation: saved.generation, seq: saved.seq, callId: saved.callId, slot: saved.slot, label: saved.label };
}

function diffContent(before: JournalCallContent, after: JournalCallContent): string[] {
  return CONTENT_FIELDS.filter((field) => canonicalJson(before[field]) !== canonicalJson(after[field]));
}
