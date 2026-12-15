import { cpus } from 'node:os';
import { describe, expect, it } from 'vitest';
import { DEFAULT_MAX_AGENTS, MAX_ITEMS_PER_CALL, defaultConcurrency } from '../../src/runtime/context.js';
import { FakeExecutor } from '../../src/executor/fake.js';
import { eventsOf, run } from '../helpers.js';

describe('concurrency', () => {
  it('defaults to clamp(cpus - 2, 2, 16)', () => {
    expect([1, 2, 4, 5, 10, 18, 64].map((n) => defaultConcurrency(n))).toEqual([2, 2, 2, 3, 8, 16, 16]);
    expect(defaultConcurrency()).toBe(Math.min(16, Math.max(2, cpus().length - 2)));
  });

  it('uses the default when none is configured', async () => {
    const result = await run('return null');
    expect(eventsOf(result.events, 'run.start')[0]?.concurrency).toBe(defaultConcurrency());
  });

  it('caps the agents running at once, across parallel, pipeline and plain calls', async () => {
    const executor = new FakeExecutor({ latencyMs: 15 });
    await run(
      `await Promise.all([
        parallel(Array.from({ length: 6 }, (_, i) => () => agent('p' + i))),
        pipeline([1, 2, 3, 4], (x) => agent('s' + x)),
        agent('solo'),
      ])
      return null`,
      { executor, concurrency: 3 },
    );
    expect(executor.calls).toHaveLength(11);
    expect(executor.maxInFlight).toBe(3);
  });
});

describe('agent cap', () => {
  it('is 1000 agents per run by default', async () => {
    const result = await run(`
      let n = 0
      try { for (;;) { await agent('a' + n); n++ } } catch (e) { return { n, name: e.name, code: e.code } }`);
    expect(DEFAULT_MAX_AGENTS).toBe(1000);
    expect(result.result).toEqual({ n: 1000, name: 'WorkflowAgentCapError', code: 'AGENT_CAP' });
  });

  it('is configurable, and an isolated agent() over the cap throws', async () => {
    const result = await run("await agent('1'); await agent('2'); try { await agent('3') } catch (e) { return e.name }", { maxAgents: 2 });
    expect(result.result).toBe('WorkflowAgentCapError');
    expect(result.executor.calls).toHaveLength(2);
  });

  it('turns agents over the cap into logged nulls inside parallel()', async () => {
    const result = await run("return await parallel([1, 2, 3, 4].map((i) => () => agent('a' + i)))", { maxAgents: 3 });
    expect(result.result).toEqual(['fake: a1', 'fake: a2', 'fake: a3', null]);
    expect(result.logs).toEqual(['parallel[3] failed: agent cap reached: a run may start at most 3 agents']);
  });

  it('rejects a whole parallel() or pipeline() started once the cap is reached', async () => {
    const result = await run(`
      await agent('only')
      const out = []
      try { await parallel([() => 1]) } catch (e) { out.push(e.name) }
      try { await pipeline([1], (x) => x) } catch (e) { out.push(e.name) }
      return out`, { maxAgents: 1 });
    expect(result.result).toEqual(['WorkflowAgentCapError', 'WorkflowAgentCapError']);
  });
});

describe('item cap', () => {
  it('is 4096 items per call: more is an error, never a truncation', async () => {
    const executor = new FakeExecutor();
    const result = await run(
      `const out = []
      try { await parallel(Array.from({ length: 4097 }, () => () => agent('x'))) } catch (e) { out.push(e.code + ': ' + e.message) }
      try { await pipeline(Array.from({ length: 4097 }, (_, i) => i), (x) => agent('y')) } catch (e) { out.push(e.code) }
      return out`,
      { executor },
    );
    expect(MAX_ITEMS_PER_CALL).toBe(4096);
    expect(result.result).toEqual(['ITEM_CAP: array length 4097 exceeds the maximum of 4096 items per parallel() or pipeline() call', 'ITEM_CAP']);
    expect(executor.calls).toHaveLength(0);
  });

  it('accepts exactly 4096 items', async () => {
    const result = await run('const out = await pipeline(Array.from({ length: 4096 }, (_, i) => i), (x) => x * 2)\nreturn [out.length, out[4095]]');
    expect(result.result).toEqual([4096, 8190]);
  });
});
