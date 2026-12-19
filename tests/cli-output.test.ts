import { describe, expect, it } from 'vitest';
import { CliOutput } from '../src/cli/output.js';
import { RunEventEmitter } from '../src/events/emitter.js';

describe('CLI event transport', () => {
  it('shows permission diagnostics on stderr in JSON mode', () => {
    const messages: string[] = [];
    const output = new CliOutput(() => {}, false, (text) => { messages.push(text); });
    const events = new RunEventEmitter('wf_sample');
    events.on(output.onEvent);
    events.emit({
      type: 'permission.gap', gap: 'read-only', message: 'result may involve writes', code: 'PERMISSION_GAP', origin: 'harness',
      call: { label: 'review', path: '', slot: 'a0', callId: 'a0', index: 0, executor: 'fake' },
      requested: { mode: 'read-only' },
    });
    expect(messages).toEqual(['dw: review: Le harnais ne peut pas garantir toutes les permissions demandées.\n']);
  });

  it('waits for an asynchronous destination without reordering the terminal record', async () => {
    let unblock!: () => void;
    const blocked = new Promise<void>((resolve) => { unblock = resolve; });
    const received: string[] = [];
    const output = new CliOutput(async (text) => {
      received.push(text);
      if (received.length === 1) await blocked;
    }, true);
    const events = new RunEventEmitter('wf_sample');
    events.on(output.onEvent);
    events.emit({ type: 'log', path: '', message: 'first' });
    events.emit({ type: 'log', path: '', message: 'second' });
    const finished = output.finish({ result: true }, 'completed', 0);

    await Promise.resolve();
    expect(received).toHaveLength(1);
    unblock();
    expect(await finished).toBe(0);
    expect(received.map((line) => JSON.parse(line))).toMatchObject([
      { type: 'log', message: 'first', seq: 0 },
      { type: 'log', message: 'second', seq: 1 },
      { type: 'run.result', result: true, status: 'completed', exitCode: 0 },
    ]);
  });

  it('signals an explicit output error when the pending event budget is exceeded', async () => {
    const received: string[] = [];
    const output = new CliOutput((text) => received.push(text), true);
    const events = new RunEventEmitter('wf_sample');
    events.on(output.onEvent);
    const message = 'sample'.repeat(110_000);
    events.emit({ type: 'log', path: '', message });
    events.emit({ type: 'log', path: '', message });

    expect(output.controller.signal.aborted).toBe(true);
    expect(await output.finish({}, 'aborted', 1)).toBe(1);
    expect(received).toHaveLength(2);
    expect(JSON.parse(received[1]!)).toMatchObject({
      type: 'run.result', status: 'aborted', exitCode: 1, error: { code: 'EVENT_OUTPUT_FAILED' },
    });
  });
});
