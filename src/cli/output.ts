import { errorInfo, type Diagnostic } from '../errors.js';
import { currentLocale, displayMessage, localizeDescriptor } from '../i18n.js';
import type { RunEvent, RunStatus } from '../events/types.js';
import { oneLine } from './terminal.js';

const VERSION = 1;
const MAX_PENDING_EVENT_BYTES = 1024 * 1024;

/** Serializes writes in event order and bounds the queue while the consumer is slow. */
export class CliOutput {
  readonly controller = new AbortController();
  private tail = Promise.resolve();
  private pendingBytes = 0;
  private failure: Diagnostic | undefined;
  private pipeFailed = false;

  constructor(
    private readonly stdout: (text: string) => unknown,
    private readonly events: boolean,
    private readonly stderr?: (text: string) => void,
  ) {}

  readonly onEvent = (event: RunEvent): void => {
    if (!this.events) {
      if (event.type === 'permission.gap') this.stderr?.(`dw: ${oneLine(event.call.label)}: ${oneLine(displayMessage(event))}\n`);
      if (event.type === 'agent.activity' && event.activity.kind === 'notice' && event.activity.level === 'warning') {
        this.stderr?.(`dw: ${oneLine(event.call.label)}: ${oneLine(displayMessage(event.activity))}\n`);
      }
      return;
    }
    if (this.failure !== undefined) return;
    try {
      const line = `${JSON.stringify({ version: VERSION, ...event })}\n`;
      const bytes = Buffer.byteLength(line);
      if (this.pendingBytes + bytes > MAX_PENDING_EVENT_BYTES) {
        this.fail('the event output queue exceeded 1 MiB', 'cli.eventQueue');
        return;
      }
      this.pendingBytes += bytes;
      this.tail = this.tail.then(async () => {
        try {
          if (!this.pipeFailed) await this.stdout(line);
        } catch (error) {
          this.pipeFailed = true;
          this.fail(errorInfo(error).message);
        } finally {
          this.pendingBytes -= bytes;
        }
      });
    } catch (error) {
      this.fail(errorInfo(error).message);
    }
  };

  async finish(payload: object, status: RunStatus, exitCode: number): Promise<number> {
    await this.tail;
    if (this.failure !== undefined) {
      payload = { ...payload, error: this.failure };
      exitCode = 1;
    }
    const data = this.events ? { ...payload, version: VERSION, type: 'run.result', status, exitCode } : payload;
    await this.stdout(`${JSON.stringify(data, null, this.events ? undefined : 2)}\n`);
    return exitCode;
  }

  private fail(message: string, messageKey?: string): void {
    this.failure ??= localizeDescriptor({
      code: 'EVENT_OUTPUT_FAILED',
      message,
      ...(messageKey === undefined ? {} : { messageKey }),
    }, currentLocale(), 'runtime');
    this.controller.abort(new Error(message));
  }
}
