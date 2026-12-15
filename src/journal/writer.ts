import type { FileHandle } from 'node:fs/promises';
import { WorkflowError } from '../errors.js';

interface Pending {
  text: string;
  resolve: () => void;
  reject: (error: WorkflowError) => void;
}

/**
 * Appends lines to an open file, in call order. Lines queued while a write
 * is in progress go out together in the next write, followed by one fsync
 * (group commit): an append resolves once its line is on disk.
 *
 * After the first failed write the writer refuses everything: the file must
 * stay a prefix of what the run did, never a sequence with a hole in it.
 */
export class LineWriter {
  private queue: Pending[] = [];
  private flushing: Promise<void> | undefined;
  private failure: WorkflowError | undefined;
  private closed = false;

  constructor(
    private readonly handle: FileHandle,
    private readonly path: string,
    private readonly sync: boolean,
  ) {}

  append(record: object): Promise<void> {
    if (this.failure) return Promise.reject(this.failure);
    if (this.closed) return Promise.reject(new WorkflowError('JOURNAL_IO', `the journal ${this.path} is closed`));
    let text: string;
    try {
      text = `${JSON.stringify(record)}\n`;
    } catch (error) {
      // Same treatment as a failed write: a missing line would leave a hole.
      this.failure = new WorkflowError('JOURNAL_IO', `cannot serialize a journal line: ${(error as Error).message}`, { cause: error });
      return Promise.reject(this.failure);
    }
    return new Promise<void>((resolve, reject) => {
      this.queue.push({ text, resolve, reject });
      this.kick();
    });
  }

  private kick(): void {
    if (this.flushing) return;
    this.flushing = this.flush().finally(() => {
      this.flushing = undefined;
      // A line may have been queued after the loop saw an empty queue.
      if (this.queue.length > 0) this.kick();
    });
  }

  /** Waits for queued lines, then closes the file. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    while (this.flushing) await this.flushing;
    await this.handle.close().catch(() => undefined);
  }

  private async flush(): Promise<void> {
    while (this.queue.length > 0) {
      const batch = this.queue;
      this.queue = [];
      if (this.failure) {
        for (const pending of batch) pending.reject(this.failure);
        continue;
      }
      try {
        await this.handle.appendFile(batch.map((pending) => pending.text).join(''), 'utf8');
        if (this.sync) await this.handle.sync();
        for (const pending of batch) pending.resolve();
      } catch (error) {
        this.failure = new WorkflowError('JOURNAL_IO', `cannot write the journal ${this.path}: ${(error as Error).message}`, { cause: error });
        for (const pending of [...batch, ...this.queue]) pending.reject(this.failure);
        this.queue = [];
      }
    }
  }
}
