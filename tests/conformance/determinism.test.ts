import { describe, expect, it } from 'vitest';
import { run } from '../helpers.js';

/**
 * The static check refuses literal Date.now/Math.random/new Date(). These
 * tests reach the same functions through aliases, so only the runtime shims
 * can stop them.
 */
const ALIASES = "const D = globalThis['Da' + 'te']\nconst M = globalThis['Ma' + 'th']\n";

async function outcome(expression: string): Promise<string> {
  const result = await run(`${ALIASES}try { const v = ${expression}; return 'ok:' + String(v) } catch (e) { return 'threw:' + e.message }`);
  return result.result as string;
}

describe('runtime determinism shims', () => {
  it.each([
    ['Date.now()', 'D.now()'],
    ['new Date()', 'new D()'],
    ['Date()', 'D()'],
    ['Date(0) called as a function', 'D(0)'],
    ['Math.random()', "M['ran' + 'dom']()"],
    ['Intl.DateTimeFormat#format()', "new Intl.DateTimeFormat('en').format()"],
    ['a subclass of Date without argument', '(() => { class X extends D {} return new X() })()'],
  ])('%s throws', async (_what, expression) => {
    const text = await outcome(expression);
    expect(text).toMatch(/^threw:/);
    expect(text).toContain('not available in workflow scripts');
  });

  it.each([
    ['new Date(ms)', 'new D(0).toISOString()', 'ok:1970-01-01T00:00:00.000Z'],
    ['new Date(string)', "new D('2020-01-02T03:04:05Z').getTime()", 'ok:1577934245000'],
    ['Date.parse', "D.parse('2020-01-01T00:00:00Z')", 'ok:1577836800000'],
    ['Date.UTC', 'D.UTC(2020, 0, 1)', 'ok:1577836800000'],
    ['a subclass of Date with an argument', '(() => { class X extends D {} return new X(5).getTime() })()', 'ok:5'],
    ['Intl.DateTimeFormat#format(date)', "new Intl.DateTimeFormat('en', { timeZone: 'UTC' }).format(new D(0))", 'ok:1/1/1970'],
  ])('%s works', async (_what, expression, expected) => {
    expect(await outcome(expression)).toBe(expected);
  });

  it('keeps the real Date unreachable', async () => {
    const result = await run(`${ALIASES}
      const viaInstance = new D(0).constructor
      const viaProto = Object.getPrototypeOf(new D(0)).constructor
      let constructed = 'blocked'
      try { new viaInstance(); constructed = 'reachable' } catch (e) {}
      return { sameInstance: viaInstance === D, sameProto: viaProto === D, protoCtor: D.prototype.constructor === D, constructed }`);
    expect(result.result).toEqual({ sameInstance: true, sameProto: true, protoCtor: true, constructed: 'blocked' });
  });

  // A wait with a timeout is a timer: a script could race an agent against
  // the clock and make different calls on a rerun. Atomics.wait would also
  // block the host event loop, where the run timeout lives.
  it.each([
    ['Atomics.waitAsync() with a timeout', 'Atomics.waitAsync(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)'],
    ['Atomics.waitAsync() without a timeout', 'Atomics.waitAsync(new Int32Array(new SharedArrayBuffer(4)), 0, 0)'],
    ['Atomics.wait()', 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)'],
  ])('%s throws', async (_what, expression) => {
    const text = await outcome(expression);
    expect(text).toMatch(/^threw:/);
    expect(text).toContain('not available in workflow scripts');
  });

  it('keeps the other Atomics operations', async () => {
    expect(await outcome('(() => { const a = new Int32Array(new SharedArrayBuffer(4)); Atomics.add(a, 0, 2); return Atomics.load(a, 0) + Atomics.notify(a, 0, 1) })()')).toBe('ok:2');
  });

  it('tells the author to pass time through args', async () => {
    const text = await outcome('D.now()');
    expect(text).toContain('args');
  });
});
