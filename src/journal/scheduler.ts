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
 * D15 on resume. Port of the "proposal" rule of
 * research/q3-journal/journal-sim.mjs, the validated version:
 *
 * - identity: scope path + content hash + occurrence (computed by agent());
 * - a saved result is served only once every saved call that started before
 *   it is decided (served, run again, or declared removed);
 * - a writer that must run (changed, new, unfinished, failed, removed) sets
 *   a barrier at its original position: no saved call at or after it is
 *   served any more. A changed or added writer takes the position of the
 *   call saved at its slot, or the earliest undecided one when the slot
 *   order of its scope depended on timing;
 * - a call guaranteed read-only sets no barrier;
 * - when nothing runs and calls wait, the earliest undecided saved call is
 *   declared removed (with a barrier if it could write).
 *
 * `entries` are the saved calls in effect order: their index is their rank
 * (the "seq" of the simulation).
 */
export class ResumeScheduler {
  private readonly decided: boolean[];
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
  ) {
    entries.forEach((saved, rank) => {
      this.byKey.set(saved.key, rank);
      // Later generations come later: the most recent call at a slot wins.
      this.bySlot.set(saved.slot, rank);
    });
    this.decided = entries.map(() => false);
    this.racy = new Set(racyScopes);
    this.detachIdle = probe?.onIdle(() => this.arm());
  }

  /** Current barrier rank (Infinity when none). For inspection and tests. */
  get barrierRank(): number {
    return this.barrier;
  }

  async decide(call: JournalCall): Promise<JournalDecision> {
    if (this.closed) return { kind: 'live' };
    const rank = this.byKey.get(call.identity.key);
    const saved = rank === undefined ? undefined : this.entries[rank];

    if (rank !== undefined && saved && !this.decided[rank]) {
      if (isReusable(saved)) return this.serveInOrder(rank, saved, call);
      // Same identity, so same permissions; canWrite may still differ if the
      // executor's guarantees changed without a new protocol version.
      const reason: RerunReason = saved.outcome ? 'failed' : 'unfinished';
      if (call.canWrite || saved.canWrite) this.lowerBarrier(rank, { reason, slot: call.slot, label: call.label });
      this.markDecided(rank);
      return { kind: 'live', rerun: { reason, previous: ref(saved) } };
    }

    if (saved) {
      // Its saved call was declared removed before the script reached it:
      // it lands as early as anything still undecided.
      if (call.canWrite || saved.canWrite) this.lowerBarrier(this.earliestOpen(), { reason: 'removed', slot: call.slot, label: call.label });
      return { kind: 'live', rerun: { reason: 'removed', previous: ref(saved) }, ...previousOf(saved) };
    }

    // No saved call has this identity: changed, fed a new input, or new.
    const slotRank = this.bySlot.get(call.slot);
    const counterpart = slotRank === undefined ? undefined : this.entries[slotRank];
    let rerun: RerunInfo;
    if (counterpart) {
      const changedFields = diffContent(counterpart.content, call.content);
      const onlyPrompt = changedFields.length === 1 && changedFields[0] === 'prompt';
      rerun = { reason: call.freshInputs && onlyPrompt ? 'input-changed' : 'changed', previous: ref(counterpart), changedFields };
    } else {
      rerun = { reason: 'new' };
    }
    if (call.canWrite) {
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
    const rank = this.earliestOpen();
    const saved = this.entries[rank];
    if (!saved) return;
    // Nothing can progress: the earliest undecided saved call will never
    // come back. It was removed from the script, or is unreachable now.
    if (saved.canWrite) this.lowerBarrier(rank, { reason: 'removed', slot: saved.slot, label: saved.label });
    this.sink.removed(rank, saved);
    this.markDecided(rank);
  }

  /**
   * A reusable saved result is served once every saved call that started
   * before it is decided, unless a barrier reaches it first. The check and
   * the decision happen in the same synchronous step: in the simulation an
   * `await` separated them, which let a writer issued in between take this
   * still-undecided rank as its barrier after the result was granted.
   */
  private async serveInOrder(rank: number, saved: StoredCall, call: JournalCall): Promise<JournalDecision> {
    for (;;) {
      // The run is over: the call will not run anyway, and no reason applies.
      if (this.closed) return { kind: 'live' };
      if (rank >= this.barrier) {
        // At or past a barrier, possibly lowered while this call waited.
        const rerun: RerunInfo = { reason: 'after-writer', previous: ref(saved), ...(this.barrierCause ? { barrier: this.barrierCause } : {}) };
        if (call.canWrite || saved.canWrite) this.lowerBarrier(rank, { reason: 'after-writer', slot: call.slot, label: call.label });
        this.markDecided(rank);
        return { kind: 'live', rerun, ...previousOf(saved) };
      }
      if (this.earliestOpen() >= rank) {
        this.markDecided(rank);
        this.sink.hit(rank, saved, call);
        const outcome = saved.outcome as NonNullable<StoredCall['outcome']>;
        return { kind: 'hit', outcome: { value: outcome.value, usage: outcome.usage, source: ref(saved) } };
      }
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
        this.arm();
      });
    }
  }

  private lowerBarrier(rank: number, cause: BarrierCause): void {
    if (rank >= this.barrier || rank >= this.entries.length) return;
    this.barrier = rank;
    this.barrierCause = cause;
    this.sink.barrier(rank, this.entries[rank] as StoredCall, cause);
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

function previousOf(saved: StoredCall): { previous?: { value: unknown } } {
  return isReusable(saved) ? { previous: { value: (saved.outcome as NonNullable<StoredCall['outcome']>).value } } : {};
}

function ref(saved: StoredCall): JournalEntryRef {
  return { generation: saved.generation, seq: saved.seq, callId: saved.callId, slot: saved.slot, label: saved.label };
}

function diffContent(before: JournalCallContent, after: JournalCallContent): string[] {
  return CONTENT_FIELDS.filter((field) => canonicalJson(before[field]) !== canonicalJson(after[field]));
}
