import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FakeExecutor } from '../../src/executor/fake.js';
import { runWorkflow } from '../../src/run.js';
import { describeWorkflowGraph } from '../../src/script/graph.js';
import type { RunEvent } from '../../src/events/types.js';
import { eventsOf, META, run, withTempDir } from '../helpers.js';

interface Node { id: string; kind: string; title: string; children: Node[] }
const flatten = (nodes: Node[]): Node[] => nodes.flatMap((node) => [node, ...flatten(node.children)]);

/** Label of the graph node each started call points at, next to the label of the call. */
async function trace(source: string, options: { args?: unknown } = {}) {
  return withTempDir(async (dir) => {
    const scriptPath = join(dir, 'workflow.js');
    await writeFile(scriptPath, source);
    const graph = await describeWorkflowGraph(scriptPath);
    const titles = new Map(flatten(graph.nodes as Node[]).map((node) => [node.id, node.title]));
    const events: RunEvent[] = [];
    await runWorkflow({ scriptPath, executors: [new FakeExecutor()], concurrency: 1, onEvent: (event) => events.push(event), ...options });
    const ends = eventsOf(events, 'agent.end');
    for (const { call } of ends) {
      const same = events.filter((event) => 'call' in event && event.call.callId === call.callId);
      expect(new Set(same.map((event) => 'call' in event && event.call.node)).size).toBe(1);
    }
    return Object.fromEntries(ends.map(({ call }) => [call.label, call.node === undefined ? undefined : titles.get(call.node)]));
  });
}

describe('link between a run and the static graph', () => {
  it('gives each call the id of its agent node, whatever launches it', async () => {
    const calls = await trace(`#!/usr/bin/env dw
export const meta = { name: 'sites', description: 'test' }
await agent('a', { label: 'direct' })
await parallel([() => agent('b', { label: 'left' }), () => agent('c', { label: 'right' })])
await parallel(['x', 'y'].map((name) => () => agent('d' + name, { label: name })))
await pipeline([1, 2], (item) => agent('e' + item, { label: 'first ' + item }), async (previous, item) => {
  return await agent('f' + item, { label: 'second ' + item })
})
for (let i = 0; i < 2; i++) { const é = '😀'; await agent(é + i, { label: 'loop ' + i }) }
async function helper(name) {
  return agent(
    'g' + name,
    { label: name },
  )
}
await helper('helped')
return await
  agent('h', {
    label: 'multi-line',
  })`);
    expect(calls).toEqual({
      direct: 'direct', left: 'left', right: 'right',
      x: 'd · {name}', y: 'd · {name}', 'first 1': 'first {item}', 'first 2': 'first {item}', 'second 1': 'second {item}', 'second 2': 'second {item}',
      'loop 0': 'loop {i}', 'loop 1': 'loop {i}', helped: 'g · {name}', 'multi-line': 'multi-line',
    });
  });

  it('keeps Windows line endings and Unicode separators aligned with the graph', async () => {
    const source = `${META}\r\n\r\nconst text = 'a\u2028b'; await agent(text, { label: 'one' })\r\nreturn agent('x', { label: 'two' })`;
    expect(await trace(source)).toEqual({ one: 'one', two: 'two' });
  });

  it('leaves the node out when the call site is not a direct agent() call', async () => {
    const calls = await trace(`${META}
const alias = agent
await alias('a', { label: 'alias' })
await parallel(['b'].map((prompt) => agent.bind(null, prompt, { label: 'bound' })))
await Promise.resolve('callback').then(agent)
return eval("agent('c', { label: 'eval' })")`);
    expect(calls).toEqual({ alias: undefined, bound: undefined, callback: undefined, eval: undefined });
  });

  it('only locates calls of the root script', async () => {
    const child = `${META}\nreturn agent('x', { label: 'child' })`;
    const result = await run("await agent('x', { label: 'root' })\nreturn workflow('child')", { workflows: { child: { script: child } } });
    expect(eventsOf(result.events, 'agent.end').map(({ call }) => [call.label, call.node !== undefined])).toEqual([['root', true], ['child', false]]);
  });

  it('works with the error settings of the script and leaves them untouched', async () => {
    const result = await run(`
      let formatted = 0
      Error.stackTraceLimit = 0
      Error.prepareStackTrace = (error, frames) => { formatted++; return 'custom ' + frames.length }
      await agent('a', { label: 'custom' })
      const seen = [Error.stackTraceLimit, formatted, new Error('x').stack]
      delete Error.prepareStackTrace
      Error.stackTraceLimit = 10
      await agent('b', { label: 'default' })
      const own = Object.hasOwn(Error, 'prepareStackTrace')
      Object.freeze(Error)
      await agent('c', { label: 'frozen' })
      return { seen, own, frozen: Object.isFrozen(Error) }`);
    expect(result.result).toEqual({ seen: [0, 0, 'custom 0'], own: false, frozen: true });
    expect(eventsOf(result.events, 'agent.end').map(({ call }) => [call.label, call.node !== undefined]))
      .toEqual([['custom', true], ['default', true], ['frozen', false]]);
  });

  it('stays out of the journal identity: moving a call keeps its cached result', async () => {
    await withTempDir(async (journalDir) => {
      const script = `${META}\nreturn agent('same', { label: 'moved' })`;
      const first = await runWorkflow({ script, executors: [new FakeExecutor()], journalDir });
      const events: RunEvent[] = [];
      await runWorkflow({
        script: `${META}\n\n\nreturn agent('same', { label: 'moved' })`, executors: [new FakeExecutor()],
        journalDir, resumeFrom: first.runId, onEvent: (event) => events.push(event),
      });
      expect(eventsOf(events, 'agent.cached')[0]?.call.node).toBe(`agent:${META.length + 10}`);
    });
  });
});
