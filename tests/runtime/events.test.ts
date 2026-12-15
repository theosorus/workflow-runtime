import { describe, expect, it } from 'vitest';
import { RunEventEmitter } from '../../src/events/emitter.js';
import type { RunEvent } from '../../src/events/types.js';

describe('run event delivery', () => {
  it('identifies each execution independently and orders reentrant events', () => {
    const first = new RunEventEmitter('wf_shared', () => 10);
    const next = new RunEventEmitter('wf_shared', () => 20);
    const events: RunEvent[] = [];
    first.onType('log', (event) => {
      if (event.message === 'first') first.emit({ type: 'log', message: 'second', path: '' });
    });
    first.on((event) => events.push(event));
    next.on((event) => events.push(event));
    first.emit({ type: 'log', message: 'first', path: '' });
    next.emit({ type: 'log', message: 'resumed', path: '' });

    expect(first.executionId).not.toBe(next.executionId);
    expect(events).toEqual([
      { type: 'log', message: 'first', path: '', runId: 'wf_shared', executionId: first.executionId, seq: 0, ts: 10 },
      { type: 'log', message: 'second', path: '', runId: 'wf_shared', executionId: first.executionId, seq: 1, ts: 10 },
      { type: 'log', message: 'resumed', path: '', runId: 'wf_shared', executionId: next.executionId, seq: 0, ts: 20 },
    ]);
  });

  it('does not share mutable payloads with the runtime or other observers', () => {
    const emitter = new RunEventEmitter('wf_test');
    const phases = [{ title: 'Collect' }];
    const meta = { name: 'sample', description: 'fixture', phases };
    const seen: RunEvent[] = [];
    emitter.onType('run.start', (event) => {
      const phase = event.meta.phases?.[0];
      if (phase) phase.title = 'Changed by subscriber';
    });
    emitter.on((event) => seen.push(event));
    emitter.emit({ type: 'run.start', meta, concurrency: 1, maxAgents: 10, budget: null });
    phases[0]!.title = 'Changed by producer';

    expect(seen[0]).toMatchObject({ meta: { phases: [{ title: 'Collect' }] } });
    expect(phases[0]).toEqual({ title: 'Changed by producer' });
  });

  it('handles async observer failures without changing delivery', async () => {
    const emitter = new RunEventEmitter('wf_test');
    const seen: string[] = [];
    emitter.onType('log', async () => {
      await Promise.resolve();
      throw new Error('observer unavailable');
    });
    emitter.on((event) => seen.push(event.type));
    emitter.emit({ type: 'log', message: 'hello', path: '' });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(seen).toEqual(['log']);
  });
});
