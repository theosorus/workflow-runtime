import { describe, expect, it } from 'vitest';
import { FakeExecutor } from '../../src/executor/fake.js';
import type { AgentRequest, AgentResult, Executor, ExecutorContext } from '../../src/executor/types.js';
import { FAKE_DEFAULT_CAPABILITIES } from '../../src/executor/fake.js';
import { eventsOf, run, runFailing } from '../helpers.js';

describe('executor contract: activity and streamed usage', () => {
  it('forwards activity and cumulative usage as events, then the final usage', async () => {
    const executor = new FakeExecutor({
      respond: () => ({
        activity: [
          { kind: 'text', text: 'thinking aloud' },
          { kind: 'tool-call', id: 't1', tool: 'read', input: { path: 'a.ts' } },
          { kind: 'tool-result', id: 't1', tool: 'read', ok: true, output: 'content' },
        ],
        usageUpdates: [{ output: 5 }, { output: 12, input: 3 }],
        usage: { output: 12, input: 3, costUsd: 0.01 },
        text: 'done',
      }),
    });
    const result = await run("return await agent('look')", { executor });
    expect(result.result).toBe('done');
    const activity = eventsOf(result.events, 'agent.activity');
    expect(activity.map((e) => e.activity.kind)).toEqual(['text', 'tool-call', 'tool-result']);
    expect(activity[1]).toMatchObject({ attempt: 1, call: { callId: 'a0' }, activity: { tool: 'read', input: { path: 'a.ts' } } });
    const usage = eventsOf(result.events, 'agent.usage');
    expect(usage.map((e) => e.usage.output)).toEqual([5, 12]);
    expect(usage[1]?.usage.input).toBe(3);
    const end = eventsOf(result.events, 'agent.end')[0];
    expect(end?.usage).toEqual({ input: 3, output: 12, cacheRead: 0, cacheWrite: 0, costUsd: 0.01 });
    expect(result.usage.output).toBe(12);
    // Order: activity and usage come between agent.start and agent.end.
    const types = result.events.map((e) => e.type);
    expect(types.indexOf('agent.start')).toBeLessThan(types.indexOf('agent.activity'));
    expect(types.lastIndexOf('agent.usage')).toBeLessThan(types.indexOf('agent.end'));
  });

  it('replaces streamed usage with the final usage, even when it is lower', async () => {
    const executor = new FakeExecutor({ respond: () => ({ usageUpdates: [{ output: 50 }], usage: { output: 40 } }) });
    const result = await run("return await agent('x')", { executor });
    expect(result.usage.output).toBe(40);
    expect(result.agents[0]?.usage.output).toBe(40);
  });

  it('keeps the streamed usage when the result has none', async () => {
    const executor: Executor = {
      id: 'stream-only',
      protocolVersion: '1',
      capabilities: FAKE_DEFAULT_CAPABILITIES,
      async run(_request: AgentRequest, ctx: ExecutorContext): Promise<AgentResult> {
        ctx.onUsage({ input: 1, output: 9, cacheRead: 0, cacheWrite: 0, costUsd: 0.5 });
        return { status: 'ok', text: 'ok' };
      },
    };
    const result = await run("return await agent('x')", { executors: [executor] });
    expect(result.usage).toEqual({ input: 1, output: 9, cacheRead: 0, cacheWrite: 0, costUsd: 0.5 });
  });

  it('lets budget.spent() see the usage of an agent that is still running', async () => {
    const executor = new FakeExecutor({
      respond: (request) =>
        request.label === 'slow' ? { usageUpdates: [{ output: 60 }], usage: { output: 60 }, latencyMs: 80 } : { latencyMs: 15 },
    });
    const result = await run(
      `const slow = agent('slow')
       await agent('probe')
       const seen = budget.spent()
       await slow
       return seen`,
      { executor, concurrency: 4 },
    );
    expect(result.result).toBe(60);
  });

  it('ignores activity and usage reported after run() returned', async () => {
    let late: ExecutorContext | undefined;
    const executor: Executor = {
      id: 'late',
      protocolVersion: '1',
      capabilities: FAKE_DEFAULT_CAPABILITIES,
      async run(_request, ctx) {
        late = ctx;
        return { status: 'ok', text: 'ok', usage: { input: 0, output: 2, cacheRead: 0, cacheWrite: 0 } };
      },
    };
    const result = await run("const r = await agent('x'); return r", { executors: [executor] });
    late?.onActivity({ kind: 'text', text: 'too late' });
    late?.onUsage({ input: 0, output: 1000, cacheRead: 0, cacheWrite: 0 });
    expect(eventsOf(result.events, 'agent.activity')).toHaveLength(0);
    expect(result.usage.output).toBe(2);
  });

  it('cuts long activity texts and drops unknown activity kinds', async () => {
    const executor = new FakeExecutor({
      respond: () => ({ activity: [{ kind: 'text', text: 'y'.repeat(10_000) }, { kind: 'bogus' } as never, { kind: 'tool-call', id: 't', tool: 'write', input: { content: 'z'.repeat(10_000) } }] }),
    });
    const result = await run("return await agent('x')", { executor });
    const activity = eventsOf(result.events, 'agent.activity');
    expect(activity).toHaveLength(2);
    const text = activity[0]?.activity;
    expect(text?.kind === 'text' && text.text.length < 4100).toBe(true);
    const call = activity[1]?.activity;
    expect(call?.kind === 'tool-call' && typeof call.input === 'string' && call.input.length < 4100).toBe(true);
  });

  it('reports the model and session the harness used', async () => {
    const executor = new FakeExecutor({ respond: () => ({ model: 'deepseek/deepseek-flash', session: 'ses_1' }) });
    const result = await run("return await agent('x')", { executor });
    expect(eventsOf(result.events, 'agent.end')[0]?.harness).toEqual({ model: 'deepseek/deepseek-flash', session: 'ses_1' });
    expect(result.agents[0]?.harness).toEqual({ model: 'deepseek/deepseek-flash', session: 'ses_1' });
  });
});

describe('executor contract: plan()', () => {
  it('emits the gaps of plan(), with their tools, and trusts its read-only guarantee', async () => {
    const executor = new FakeExecutor({
      capabilities: { enforceReadOnly: false },
      plan: () => ({ gaps: [{ kind: 'tool-lists', tools: ['bash'], message: 'bash not granted' }], readOnly: true }),
    });
    const result = await run("return await agent('x', { dw: { permissions: { mode: 'read-only', tools: { allow: ['bash'] } } } })", { executor });
    const gaps = eventsOf(result.events, 'permission.gap');
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toMatchObject({ gap: 'tool-lists', tools: ['bash'], message: 'bash not granted' });
    expect(result.journal.entries[0]?.call.canWrite).toBe(false);
  });

  it('never counts a write-mode call as read-only, whatever plan() says', async () => {
    const executor = new FakeExecutor({ plan: () => ({ gaps: [], readOnly: true }) });
    const result = await run("return await agent('x')", { executor });
    expect(result.journal.entries[0]?.call.canWrite).toBe(true);
  });

  it('passes the call to plan() and throws CAPABILITY when plan() refuses it', async () => {
    const seen: unknown[] = [];
    const executor = new FakeExecutor({
      plan: (input) => {
        seen.push(input);
        throw new Error('model must be provider/model');
      },
    });
    const result = await run(
      `try { await agent('x', { model: 'haiku', effort: 'high' }); return 'no' } catch (e) { return e.code + ': ' + e.message }`,
      { executor },
    );
    expect(result.result).toBe('CAPABILITY: executor "fake" refused the call: model must be provider/model');
    expect(seen[0]).toEqual({ permissions: { mode: 'write' }, model: 'haiku', effort: 'high' });
    expect(executor.calls).toHaveLength(0);
    expect(eventsOf(result.events, 'agent.start')).toHaveLength(0);
  });
});

describe('executor contract: error codes', () => {
  it('throws in the script when the harness reports STRUCTURED_OUTPUT', async () => {
    const executor = new FakeExecutor({ respond: () => ({ status: 'error', error: { code: 'STRUCTURED_OUTPUT', message: 'no output matching the schema' } }) });
    const { error, events } = await runFailing(
      "await agent('x', { schema: { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] } })",
      { executor },
    );
    expect(error.message).toContain('no output matching the schema');
    expect(eventsOf(events, 'agent.error')[0]).toMatchObject({ thrown: true, error: { code: 'STRUCTURED_OUTPUT' } });
  });

  it('returns null for a usage limit and reports retryable and resetsAt', async () => {
    const executor = new FakeExecutor({
      respond: () => ({ status: 'error', error: { code: 'USAGE_LIMIT', message: 'limit reached', retryable: true, resetsAt: 1_900_000_000_000 } }),
    });
    const result = await run("return await agent('x')", { executor });
    expect(result.result).toBeNull();
    expect(eventsOf(result.events, 'agent.error')[0]).toMatchObject({
      thrown: false,
      retryable: true,
      resetsAt: 1_900_000_000_000,
      error: { code: 'USAGE_LIMIT', message: 'limit reached' },
    });
  });
});
