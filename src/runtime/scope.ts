import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * A place in the structure of a script (D15). The root scope has
 * path "". Every parallel() branch, pipeline() item and stage, and child
 * workflow() opens a scope:
 *
 *   par0[1]            branch 1 of the first parallel() of the root
 *   pipe0[2]           item 2 of the first pipeline() of the root
 *   pipe0[2].s1        stage 1 of that item
 *   pipe0[2].s1/wf0    first child workflow called from that stage
 *
 * Counters are kept per kind (agents, parallel, pipeline, workflow), so that
 * adding an agent call does not rename the pipelines that follow it.
 */
export class Scope {
  /**
   * Operations issued from this scope and not settled: live agent calls,
   * and parallel(), pipeline() and workflow() calls.
   */
  inFlight = 0;
  /** Run epoch at the last operation issued from this scope. */
  lastIssueEpoch = -1;
  /** Set once an operation was issued while another one was in flight, after time had passed. */
  racy = false;

  private agentCount = 0;
  private readonly kindCounts = new Map<string, number>();
  private readonly occurrences = new Map<string, number>();
  /** A new result reached this scope (see markFresh). */
  private fresh = false;
  /** This scope or one below it is fresh. */
  private freshBelow = false;

  /**
   * @param stage a pipeline stage: what reaches it also reaches the later
   * stages of the same item (its parent scope).
   */
  constructor(
    readonly path: string,
    readonly parent?: Scope,
    private readonly stage = false,
  ) {}

  /** Opens a scope below this one, for example "par0[1]" or "wf0". */
  child(segment: string): Scope {
    return new Scope(this.path === '' ? segment : `${this.path}/${segment}`, this);
  }

  /** Opens a pipeline stage scope below an item scope: "pipe0[2]" becomes "pipe0[2].s1". */
  extend(suffix: string): Scope {
    return new Scope(`${this.path}${suffix}`, this, true);
  }

  /**
   * A live result of a resumed run that differs from the saved one was
   * returned in this scope. Calls issued afterwards in this scope, below it
   * and, for a pipeline stage, in the later stages of the item have fresh
   * inputs (JournalCall.freshInputs).
   */
  markFresh(): void {
    this.fresh = true;
    if (this.stage && this.parent) this.parent.fresh = true;
    for (let scope: Scope | undefined = this; scope; scope = scope.parent) scope.freshBelow = true;
  }

  /** Called by parallel(), pipeline() and workflow() when they settle: their results now reach this scope. */
  absorb(children: readonly Scope[]): void {
    if (children.some((child) => child.freshBelow)) this.markFresh();
  }

  hasFreshInputs(): boolean {
    for (let scope: Scope | undefined = this; scope; scope = scope.parent) if (scope.fresh) return true;
    return false;
  }

  /** Next identifier for a structured call of the given kind: "par0", "pipe1", "wf0"... */
  nextId(kind: 'par' | 'pipe' | 'wf'): string {
    const n = this.kindCounts.get(kind) ?? 0;
    this.kindCounts.set(kind, n + 1);
    return `${kind}${n}`;
  }

  /** Registers an agent call: its local index, slot and occurrence among identical calls. */
  registerCall(contentHash: string): { index: number; slot: string; occurrence: number } {
    const index = this.agentCount++;
    const occurrence = this.occurrences.get(contentHash) ?? 0;
    this.occurrences.set(contentHash, occurrence + 1);
    const slot = this.path === '' ? `a${index}` : `${this.path}/a${index}`;
    return { index, slot, occurrence };
  }

  /**
   * Notes an operation issued at `epoch` (the run's count of finished live
   * agents). Same rule as research/q3-journal/journal-sim.mjs: if another
   * operation of this scope is still in flight and time has passed since the
   * last issue, the order of operations in this scope depends on response
   * times. The simulation applies it to agent calls; it is applied here to
   * parallel(), pipeline() and workflow() calls as well, whose ids
   * ("par1", "pipe0"...) would otherwise swap silently between runs.
   */
  noteIssue(epoch: number): boolean {
    const becameRacy = !this.racy && this.inFlight > 0 && this.lastIssueEpoch !== epoch;
    if (becameRacy) this.racy = true;
    this.lastIssueEpoch = epoch;
    return becameRacy;
  }
}

/** Tracks the current scope across awaits, including inside the script VM. */
export class ScopeTracker {
  private readonly storage = new AsyncLocalStorage<Scope>();

  current(): Scope | undefined {
    return this.storage.getStore();
  }

  run<T>(scope: Scope, fn: () => T): T {
    return this.storage.run(scope, fn);
  }
}
