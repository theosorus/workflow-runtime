import { describe, expect, it } from 'vitest';
import { FakeExecutor } from '../../src/executor/fake.js';
import { runWorkflow } from '../../src/run.js';
import { delay, eventsOf, run, runFailing, script } from '../helpers.js';

const stalledNotices = (events: Awaited<ReturnType<typeof run>>['events']) =>
  eventsOf(events, 'agent.activity').filter((event) => event.activity.kind === 'notice' && event.activity.code === 'AGENT_STALLED');

describe('silent agents (stallMs)', () => {
  it('restarts a silent attempt from the same prompt and keeps its answer', async () => {
    const executor = new FakeExecutor({ respond: (_, ctx) => ({ latencyMs: ctx.attempt === 1 ? 2_000 : 0 }) });
    const result = await run("return await agent('x', { stallMs: 40 })", { executor });
    expect(result.result).toBe('fake: x');
    expect(executor.prompts).toEqual(['x', 'x']);
    expect(stalledNotices(result.events)).toHaveLength(1);
    expect(stalledNotices(result.events)[0]?.activity).toMatchObject({ level: 'warning', message: expect.stringContaining('restart 1 of 5') });
  });

  it('does not count the time the agent spends in its own tool calls', async () => {
    const executor = new FakeExecutor({ respond: () => ({ activity: [{ kind: 'tool-call', id: 't1', tool: 'bash' }], latencyMs: 200 }) });
    const result = await run("return await agent('x', { stallMs: 40 })", { executor });
    expect(result.result).toBe('fake: x');
    expect(executor.calls).toHaveLength(1);
  });

  it('counts again once the tool has answered', async () => {
    const executor = new FakeExecutor({
      respond: (_, ctx) => ({
        activity: [{ kind: 'tool-call', id: 't1', tool: 'bash' }, { kind: 'tool-result', id: 't1', ok: true }],
        latencyMs: ctx.attempt === 1 ? 2_000 : 0,
      }),
    });
    const result = await run("return await agent('x', { stallMs: 40 })", { executor });
    expect(executor.calls).toHaveLength(2);
    expect(result.result).toBe('fake: x');
  });

  it('does not count a wait for a usage limit to reset', async () => {
    const executor = new FakeExecutor({
      respond: () => ({ activity: [{ kind: 'notice', level: 'warning', code: 'USAGE_LIMIT', message: 'usage limit reached' }], latencyMs: 200 }),
    });
    const result = await run("return await agent('x', { stallMs: 40 })", { executor });
    expect(executor.calls).toHaveLength(1);
    expect(result.result).toBe('fake: x');
  });

  it('keeps an agent that goes on producing output', async () => {
    const executor = new FakeExecutor({
      respond: async (_, ctx) => {
        for (let i = 0; i < 8; i++) {
          ctx.onActivity({ kind: 'text', text: `step ${i}` });
          await delay(20);
        }
        return {};
      },
    });
    const result = await run("return await agent('x', { stallMs: 60 })", { executor });
    expect(executor.calls).toHaveLength(1);
    expect(stalledNotices(result.events)).toHaveLength(0);
  });

  it('gives up after six silent attempts: null inside parallel()', async () => {
    const executor = new FakeExecutor({ respond: () => ({ latencyMs: 2_000 }) });
    const result = await run("return await parallel([() => agent('x')])", { executor, stallMs: 20 });
    expect(result.result).toEqual([null]);
    expect(executor.calls).toHaveLength(6);
    expect(stalledNotices(result.events)).toHaveLength(5);
    expect(eventsOf(result.events, 'agent.error')[0]?.error).toMatchObject({ code: 'AGENT_STALLED', message: 'agent stalled on all 6 attempts' });
  });

  it('gives up after six silent attempts: the run fails when the call is awaited directly', async () => {
    const executor = new FakeExecutor({ respond: () => ({ latencyMs: 2_000 }) });
    const { error } = await runFailing("return await agent('x')", { executor, stallMs: 20 });
    expect(error.message).toContain('agent stalled on all 6 attempts');
    expect(executor.calls).toHaveLength(6);
  });

  it('refuses an invalid run-level stallMs', async () => {
    await expect(runWorkflow({ script: script('return 1'), executors: [], stallMs: 0 }))
      .rejects.toMatchObject({ code: 'INVALID_RUN_OPTIONS' });
  });
});
