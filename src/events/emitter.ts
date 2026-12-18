import { randomUUID } from 'node:crypto';
import { currentLocale } from '../i18n.js';
import type { RunEvent, RunEventBody, RunEventListener, RunEventOf, RunEventType } from './types.js';

/**
 * Delivers immutable event snapshots in order. Listeners do not share objects
 * with the run, and a throw or rejected callback does not interrupt execution.
 */
export class RunEventEmitter {
  private readonly listeners = new Set<RunEventListener>();
  private readonly queue: RunEvent[] = [];
  private seq = 0;
  private closed = false;
  private dispatching = false;

  constructor(
    readonly runId: string,
    private readonly now: () => number = Date.now,
    readonly executionId: string = randomUUID(),
  ) {}

  on(listener: RunEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onType<T extends RunEventType>(type: T, listener: (event: RunEventOf<T>) => void): () => void {
    return this.on((event) => {
      if (event.type === type) return listener(event as RunEventOf<T>);
    });
  }

  emit(body: RunEventBody): void {
    if (this.closed) return;
    const seq = this.seq++;
    if (body.type === 'run.end') this.closed = true;
    if (this.listeners.size === 0) return;

    const event = structuredClone({ ...body, runId: this.runId, executionId: this.executionId, seq, ts: this.now(), locale: currentLocale() });
    freezeSnapshot(event);
    this.queue.push(event);
    if (this.dispatching) return;

    this.dispatching = true;
    for (const pending of this.queue) this.deliver(pending);
    this.queue.length = 0;
    this.dispatching = false;
  }

  private deliver(event: RunEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        const returned: unknown = listener(event);
        if (returned !== undefined) void Promise.resolve(returned).catch(() => undefined);
      } catch {
        // A faulty client must not change the outcome of the run.
      }
    }
  }
}

function freezeSnapshot(value: unknown): void {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return;
  Object.freeze(value);
  for (const child of Object.values(value)) freezeSnapshot(child);
}
