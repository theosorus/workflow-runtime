import { describe, expect, it } from 'vitest';
import { FakeExecutor } from '../../src/executor/fake.js';
import { eventsOf, run } from '../helpers.js';

describe('script realm', () => {
  it('has no filesystem, shell, network, require, process or timers', async () => {
    const names = ['require', 'process', 'module', 'exports', '__dirname', 'Buffer', 'fetch', 'setTimeout', 'setInterval', 'setImmediate', 'queueMicrotask', 'structuredClone', 'performance', 'crypto'];
    const result = await run(`return ${JSON.stringify(names)}.filter((n) => typeof globalThis[n] !== 'undefined')`);
    expect(result.result).toEqual([]);
  });

  it('only adds the workflow globals to the JS intrinsics', async () => {
    const result = await run("return Object.getOwnPropertyNames(globalThis).filter((k) => /^[a-z]/.test(k) && !['globalThis', 'undefined', 'eval', 'isFinite', 'isNaN', 'parseFloat', 'parseInt', 'decodeURI', 'decodeURIComponent', 'encodeURI', 'encodeURIComponent', 'escape', 'unescape'].includes(k)).sort()");
    expect(result.result).toEqual(['agent', 'args', 'budget', 'console', 'log', 'parallel', 'phase', 'pipeline', 'workflow']);
  });

  it('redirects console to log()', async () => {
    const result = await run("console.log('a', 1, { b: 2 })\nconsole.error(new Error('bad'))\nlog('plain')\nreturn null");
    expect(result.logs).toEqual(['a 1 {"b":2}', 'Error: bad', 'plain']);
    expect(eventsOf(result.events, 'log').map((e) => e.message)).toEqual(result.logs);
  });

  it('passes args verbatim as structured data, undefined when absent', async () => {
    const withArgs = await run('return { isArray: Array.isArray(args.files), n: args.files.length, nested: args.cfg.deep.x }', {
      args: { files: ['a.ts', 'b.ts'], cfg: { deep: { x: 1 } } },
    });
    expect(withArgs.result).toEqual({ isArray: true, n: 2, nested: 1 });
    const without = await run('return typeof args');
    expect(without.result).toBe('undefined');
  });

  it('copies args: changes made by the script do not reach the caller', async () => {
    const args = { list: [1, 2] };
    await run('args.list.push(3); return null', { args });
    expect(args).toEqual({ list: [1, 2] });
  });

  it('returns the script result as host data', async () => {
    const result = await run('return { n: 1, s: "x", list: [1, { a: null }], fn: () => 1, date: new Date(0) }');
    expect(result.result).toEqual({ n: 1, s: 'x', list: [1, { a: null }], date: new Date(0) });
    expect(Object.getPrototypeOf(result.result)).toBe(Object.prototype);
  });
});

describe('no host object reaches the script', () => {
  const PROBE = `
    const probes = {}
    const check = (name, value) => {
      if (value === null || value === undefined) { probes[name] = 'nullish'; return }
      const F = value.constructor && value.constructor.constructor
      probes[name] = F ? F('return typeof process + "/" + typeof require')() : 'no-ctor'
    }`;

  it('hooks, args, budget, console, promises, results and errors are objects of the script realm', async () => {
    const executor = new FakeExecutor({ respond: (req) => (req.schema ? { structured: { n: { deep: [1] } } } : undefined) });
    const result = await run(
      `${PROBE}
      check('agent', agent); check('parallel', parallel); check('pipeline', pipeline); check('workflow', workflow)
      check('phase', phase); check('log', log); check('console', console); check('console.log', console.log)
      check('budget.spent', budget.spent); check('args', args); check('args.nested', args.nested)
      check('args.date', args.date); check('args.map', args.map); check('args.set', args.set)
      const p = agent('x', { schema: { type: 'object', required: ['n'], properties: { n: { type: 'object' } } } })
      check('promise', p)
      const r = await p
      check('result', r); check('result.n', r.n); check('result.n.deep', r.n.deep)
      check('text', await agent('t'))
      try { await agent(1) } catch (e) { check('error', e) }
      try { await parallel('nope') } catch (e) { check('parallel error', e) }
      check('parallel result', await parallel([() => 1]))
      check('pipeline result', await pipeline([1], (x) => x))
      check('global', globalThis)
      return probes`,
      { executor, args: { nested: { a: 1 }, date: new Date(5), map: new Map([[1, { v: 2 }]]), set: new Set([1]) } },
    );
    const probes = result.result as Record<string, string>;
    for (const [name, value] of Object.entries(probes)) {
      expect([name, value]).toEqual([name, 'undefined/undefined']);
    }
    expect(Object.keys(probes)).toHaveLength(24);
  });

  it('keeps Map, Set and Date values of args usable', async () => {
    const result = await run('return { m: args.map.get(1).v, s: args.set.has(1), d: args.date.getTime(), isDate: args.date instanceof Date }', {
      args: { map: new Map([[1, { v: 2 }]]), set: new Set([1]), date: new Date(5) },
    });
    expect(result.result).toEqual({ m: 2, s: true, d: 5, isDate: true });
  });

  it('exposes no host function through stack trace call sites', async () => {
    const result = await run(`
      let frames = []
      Error.prepareStackTrace = (e, sites) => { frames = sites; return 'stack' }
      try { await agent(2) } catch (e) { e.stack }
      Error.prepareStackTrace = undefined
      return frames.map((f) => {
        const self = f.getThis(); const fn = f.getFunction()
        const viaThis = self && self.constructor && self.constructor.constructor ? self.constructor.constructor('return typeof process')() : 'none'
        const viaFn = fn && fn.constructor ? fn.constructor('return typeof process')() : 'none'
        return viaThis + '/' + viaFn
      }).filter((s) => s !== 'none/none' && s !== 'undefined/undefined' && s !== 'none/undefined' && s !== 'undefined/none')`);
    expect(result.result).toEqual([]);
  });
});
