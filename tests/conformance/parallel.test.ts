import { describe, expect, it } from 'vitest';
import { FakeExecutor } from '../../src/executor/fake.js';
import { run } from '../helpers.js';

describe('parallel()', () => {
  it('is a barrier and keeps the order of the thunks', async () => {
    const executor = new FakeExecutor({ latencyMs: (req) => (req.prompt === 'slow' ? 50 : 1) });
    const result = await run(
      `const out = await parallel([() => agent('slow'), () => agent('fast')])
      log('after')
      return out`,
      { executor },
    );
    expect(result.result).toEqual(['fake: slow', 'fake: fast']);
    const slowEnd = executor.calls.find((c) => c.request.prompt === 'slow')?.endedAt ?? Infinity;
    const afterLog = result.events.find((e) => e.type === 'log');
    expect(afterLog?.ts).toBeGreaterThanOrEqual(slowEnd);
  });

  it('takes functions, not promises', async () => {
    const result = await run("try { await parallel([agent('x')]) } catch (e) { return e.name + ': ' + e.message }");
    expect(result.result).toBe('TypeError: parallel() expects an array of functions, not promises. Wrap each call: () => agent(...)');
  });

  it('turns a failure into null at its position and never rejects', async () => {
    const result = await run("return await parallel([() => 1, () => { throw new Error('boom') }, async () => { throw new TypeError('bad') }, () => 4])");
    expect(result.result).toEqual([1, null, null, 4]);
    expect(result.logs).toEqual(['parallel[1] failed: boom', 'parallel[2] failed: bad']);
  });

  it('returns null without a log line for an agent that errored', async () => {
    const executor = new FakeExecutor({ respond: (req) => (req.prompt === 'b' ? { status: 'error', error: { message: 'api' } } : undefined) });
    const result = await run("return await parallel([() => agent('a'), () => agent('b')])", { executor });
    expect(result.result).toEqual(['fake: a', null]);
    expect(result.logs).toEqual([]);
  });

  it('rejects a non-array argument', async () => {
    const result = await run("try { await parallel(() => 1) } catch (e) { return e.name }");
    expect(result.result).toBe('TypeError');
  });

  it('returns [] for no thunks', async () => {
    const result = await run('return await parallel([])');
    expect(result.result).toEqual([]);
  });

  it('composes with pipeline()', async () => {
    const result = await run(`return await pipeline(['a', 'b'],
      (x) => parallel([() => agent(x + '1'), () => agent(x + '2')]),
      (pair) => pair.join(','))`);
    expect(result.result).toEqual(['fake: a1,fake: a2', 'fake: b1,fake: b2']);
  });
});
