import type { RunEvent, RunEventBody, RunEventListener, RunEventOf, RunEventType } from './types.js';

/**
 * Typed event emitter of one run. Stamps every event with the run id, a
 * sequence number and a host timestamp. A listener that throws never breaks
 * the run. Events emitted after run.end are dropped.
 */
export class RunEventEmitter {
  private readonly listeners = new Set<RunEventListener>();
  private seq = 0;
  private closed = false;

  constructor(
    readonly runId: string,
    private readonly now: () => number = Date.now,
  ) {}

  on(listener: RunEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onType<T extends RunEventType>(type: T, listener: (event: RunEventOf<T>) => void): () => void {
    return this.on((event) => {
      if (event.type === type) listener(event as RunEventOf<T>);
    });
  }

  emit(body: RunEventBody): void {
    if (this.closed) return;
    const event = { ...body, runId: this.runId, seq: this.seq++, ts: this.now() } as RunEvent;
    if (body.type === 'run.end') this.closed = true;
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // A faulty client must not change the outcome of the run.
      }
    }
  }
}
