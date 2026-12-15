import { describe, expect, it } from 'vitest';
import { FakeExecutor } from '../../src/executor/fake.js';
import { run } from '../helpers.js';

describe('pipeline()', () => {
  it('has no barrier between stages', async () => {
    const executor = new FakeExecutor({ latencyMs: (req) => (req.prompt === 's1 slow' ? 80 : 5) });
    const result = await run("return await pipeline(['slow', 'fast'], (x) => agent('s1 ' + x), (r, x) => agent('s2 ' + x))", { executor });
    expect(result.result).toEqual(['fake: s2 slow', 'fake: s2 fast']);
    const call = (prompt: string) => executor.calls.find((c) => c.request.prompt === prompt);
    // Stage 2 of the fast item started while stage 1 of the slow item was still running.
    expect(call('s2 fast')?.startedAt).toBeLessThan(call('s1 slow')?.endedAt ?? 0);
    expect(call('s2 fast')?.order).toBeLessThan(call('s2 slow')?.order ?? -1);
  });

  it('calls each stage with (prevResult, originalItem, index); prev is the item for the first stage', async () => {
    const result = await run(`return await pipeline(['a', 'b'],
      (prev, item, index) => ({ s0: [prev, item, index] }),
      (prev, item, index) => ({ ...prev, s1: [typeof prev, item, index] }))`);
    expect(result.result).toEqual([
      { s0: ['a', 'a', 0], s1: ['object', 'a', 0] },
      { s0: ['b', 'b', 1], s1: ['object', 'b', 1] },
    ]);
  });

  it('turns an item whose stage throws into null, with a log line, and skips its later stages', async () => {
    const result = await run(`
      const seen = []
      const out = await pipeline([1, 2, 3],
        (x) => { if (x === 2) throw new Error('boom'); return x * 10 },
        (x) => { seen.push(x); return x + 1 })
      return { out, seen }`);
    expect(result.result).toEqual({ out: [11, null, 31], seen: [10, 30] });
    expect(result.logs).toEqual(['pipeline[1] failed: boom']);
  });

  it('stops an item silently when a stage returns null', async () => {
    const result = await run(`
      const seen = []
      const out = await pipeline([1, 2], (x) => (x === 1 ? null : x), (x) => { seen.push(x); return x })
      return { out, seen }`);
    expect(result.result).toEqual({ out: [null, 2], seen: [2] });
    expect(result.logs).toEqual([]);
  });

  it('keeps the length and order of the items whatever the response times', async () => {
    const executor = new FakeExecutor({ latencyMs: (req) => 40 - Number(req.prompt) * 8 });
    const result = await run("return await pipeline([0, 1, 2, 3, 4], (x) => agent(String(x)))", { executor });
    expect(result.result).toEqual(['fake: 0', 'fake: 1', 'fake: 2', 'fake: 3', 'fake: 4']);
  });

  it('returns [] for no items', async () => {
    const result = await run('return await pipeline([], (x) => x)');
    expect(result.result).toEqual([]);
  });

  it('awaits items that are promises, and keeps null items null', async () => {
    const result = await run('return await pipeline([Promise.resolve(1), null, 3], (x) => x + 1)');
    expect(result.result).toEqual([2, null, 4]);
  });

  it('rejects a non-array first argument and non-function stages', async () => {
    const result = await run(`
      const out = []
      try { await pipeline('abc', (x) => x) } catch (e) { out.push(e.name + ': ' + e.message) }
      try { await pipeline([1], 'stage') } catch (e) { out.push(e.name + ': ' + e.message) }
      return out`);
    expect(result.result).toEqual([
      'TypeError: pipeline() expects an array as the first argument',
      'TypeError: pipeline() stages must be functions: pipeline(items, item => ..., result => ...)',
    ]);
  });

  it('logs a null agent result as a silent stop, not a failure', async () => {
    const executor = new FakeExecutor({ respond: (req) => (req.prompt === 'b' ? { status: 'skipped' } : undefined) });
    const result = await run("return await pipeline(['a', 'b'], (x) => agent(x), (r) => r + '!')", { executor });
    expect(result.result).toEqual(['fake: a!', null]);
    expect(result.logs).toEqual([]);
  });
});
