import { describe, expect, it } from 'vitest';
import { WorkflowError } from '../../src/errors.js';
import { FakeExecutor } from '../../src/executor/fake.js';
import { runWorkflow } from '../../src/run.js';
import { run, script, withTempDir } from '../helpers.js';

describe('budget', () => {
  it('has total null and remaining() Infinity without a budget', async () => {
    const result = await run('return [budget.total, budget.spent(), budget.remaining() === Infinity]');
    expect(result.result).toEqual([null, 0, true]);
  });

  it('is a frozen object with total, spent() and remaining()', async () => {
    const result = await run(
      "let assigned = 'no'\ntry { budget.total = 5; assigned = 'yes' } catch (e) { assigned = e.name }\nreturn [Object.isFrozen(budget), budget.total, Object.getPrototypeOf(budget), assigned]",
      { budget: 100 },
    );
    expect(result.result).toEqual([true, 100, null, 'TypeError']);
  });

  it('counts output tokens only', async () => {
    const executor = new FakeExecutor({ usage: { input: 1000, output: 7, cacheRead: 50, cacheWrite: 20 } });
    const result = await run("await agent('a'); await agent('b'); return [budget.spent(), budget.remaining()]", { executor, budget: 100 });
    expect(result.result).toEqual([14, 86]);
    expect(result.usage).toEqual({ input: 2000, output: 14, cacheRead: 100, cacheWrite: 40 });
  });

  it('is a hard ceiling checked at launch: a launched agent finishes, the next one throws', async () => {
    const executor = new FakeExecutor({ usage: { output: 6 } });
    const result = await run(
      `await agent('a'); await agent('b')
      const spent = budget.spent()
      try { await agent('c') } catch (e) { return { spent, remaining: budget.remaining(), name: e.name, code: e.code } }`,
      { executor, budget: 10 },
    );
    // b was launched with 6 spent and ran to the end: the total is exceeded.
    expect(result.result).toEqual({ spent: 12, remaining: 0, name: 'WorkflowBudgetExceededError', code: 'BUDGET_EXCEEDED' });
    expect(executor.calls).toHaveLength(2);
  });

  it('turns agents over budget into null in parallel(), with a log line', async () => {
    const executor = new FakeExecutor({ usage: { output: 10 }, latencyMs: (req) => (req.prompt === 'gate' ? 20 : 1) });
    const result = await run("return await parallel([() => agent('a'), async () => { await agent('gate'); return agent('b') }])", { executor, budget: 10 });
    expect(result.result).toEqual(['fake: a', null]);
    expect(result.logs).toEqual(['parallel: 1 slot dropped, token budget exceeded']);
  });

  it('can continue orchestration after the budget is spent', async () => {
    const executor = new FakeExecutor({ usage: { output: 10 } });
    const result = await run("await agent('first'); return parallel([() => agent('a'), () => 'local'])", { executor, budget: 10 });
    expect(result.result).toEqual([null, 'local']);
    expect(executor.prompts).toEqual(['first']);
  });

  it('admits each paid structured-output retry separately', async () => {
    const executor = new FakeExecutor({
      capabilities: { structuredOutput: 'none' },
      respond: () => ({ text: 'invalid answer', usage: { output: 7 } }),
    });
    const result = await run(
      "try { await agent('a', { schema: { type: 'object' } }) } catch (error) { return error.code }",
      { executor, budget: 1 },
    );
    expect(result.result).toBe('BUDGET_EXCEEDED');
    expect(result.usage.output).toBe(7);
    expect(executor.calls).toHaveLength(1);
  });

  it('replays script-visible usage without spending it again', async () => {
    await withTempDir(async (journalDir) => {
      const executor = new FakeExecutor({ usage: { output: 3 } });
      const options = {
        script: script("await agent('first'); return budget.remaining() > 0 ? await agent('extra') : budget.spent()"),
        journalDir, budget: 3, executors: [executor],
      };
      const first = await runWorkflow(options);
      const resumed = await runWorkflow({ ...options, resumeFrom: first.runId });
      expect([first.result, resumed.result]).toEqual([3, 3]);
      expect(resumed.usage.output).toBe(0);
      expect(executor.prompts).toEqual(['first']);
    });
  });

  it('serves an unchanged cached reader after a paid call spends the new budget', async () => {
    await withTempDir(async (journalDir) => {
      const executor = new FakeExecutor({ usage: { output: 1 } });
      const reader = "{ dw: { permissions: { mode: 'read-only' } } }";
      const body = (first: string, last: string) => script(`await agent('${first}', ${reader}); return parallel([() => agent('cached', ${reader}), () => agent('${last}', ${reader})])`);
      const first = await runWorkflow({ script: body('first', 'old'), journalDir, executors: [executor] });
      const resumed = await runWorkflow({ script: body('changed', 'new'), journalDir, resumeFrom: first.runId, executors: [executor], budget: 1 });
      expect(resumed.result).toEqual(['fake: cached', null]);
      expect(resumed.agents.map((agent) => agent.status)).toEqual(['ok', 'cached', 'error']);
      expect(resumed.usage.output).toBe(1);
    });
  });

  it('turns items over budget into null in pipeline(), with a log line', async () => {
    const executor = new FakeExecutor({ usage: { output: 10 }, latencyMs: (req) => (req.prompt === 's1 a' ? 1 : 30) });
    const result = await run("return await pipeline(['a', 'b'], (x) => agent('s1 ' + x), (r) => agent('s2 ' + r))", { executor, budget: 15 });
    // s1 a ends first (spent 10), s2 for a launches (spent < 15), then b's stage 2 is over budget.
    expect(result.result).toEqual(['fake: s2 fake: s1 a', null]);
    expect(result.logs).toEqual(['pipeline: 1 item dropped, token budget exceeded']);
  });

  it('checks the budget again when a queued agent gets its slot', async () => {
    const executor = new FakeExecutor({ usage: { output: 10 }, latencyMs: 5 });
    const result = await run("return await parallel([() => agent('a'), () => agent('b'), () => agent('c')])", { executor, budget: 10, concurrency: 1 });
    expect(result.result).toEqual(['fake: a', null, null]);
    expect(executor.calls).toHaveLength(1);
    expect(result.logs).toEqual(['parallel: 2 slots dropped, token budget exceeded']);
  });

  it('checks the budget after a pending journal write and before starting the agent', async () => {
    let recordFirst!: () => void;
    const recorded = new Promise<void>((resolve) => { recordFirst = resolve; });
    const executor = new FakeExecutor({ usage: { output: 10 } });
    const result = await runWorkflow({
      script: script("return await parallel([() => agent('first'), () => agent('second')])"),
      executors: [executor],
      budget: 10,
      concurrency: 2,
      journal: {
        begin: async () => ({ kind: 'live' }),
        async start(call) { if (call.label === 'second') await recorded; },
        async record(call) { if (call.label === 'first') recordFirst(); },
        end: async () => {},
      },
    });
    expect(result.result).toEqual(['fake: first', null]);
    expect(executor.prompts).toEqual(['first']);
  });

  it.each([0, -5, Number.NaN, Number.POSITIVE_INFINITY])('refuses a budget of %s', async (budget) => {
    await expect(runWorkflow({ script: script('return 1'), executors: [new FakeExecutor()], budget })).rejects.toMatchObject({
      code: 'INVALID_RUN_OPTIONS',
    });
    await expect(runWorkflow({ script: script('return 1'), executors: [new FakeExecutor()], budget })).rejects.toBeInstanceOf(WorkflowError);
  });
});
