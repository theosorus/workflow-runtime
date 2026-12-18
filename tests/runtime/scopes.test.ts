import { describe, expect, it } from 'vitest';
import { FakeExecutor } from '../../src/executor/fake.js';
import type { Journal, JournalCall, JournalDecision } from '../../src/journal/types.js';
import { sha256 } from '../../src/runtime/hash.js';
import { META, eventsOf, run } from '../helpers.js';

function slots(result: Awaited<ReturnType<typeof run>>): Record<string, string> {
  return Object.fromEntries(result.agents.map((a) => [a.label, a.slot]));
}

describe('scopes and call identity', () => {
  it('gives every call a readable path, a local index and a slot', async () => {
    const result = await run(`
      await agent('root a', { label: 'root a' })
      await agent('root b', { label: 'root b' })
      await parallel([() => agent('p0', { label: 'p0' }), async () => { await agent('p1 x', { label: 'p1 x' }); await agent('p1 y', { label: 'p1 y' }) }])
      await pipeline(['i0', 'i1', 'i2'], (x) => agent('s0 ' + x, { label: 's0 ' + x }), (r, x) => agent('s1 ' + x, { label: 's1 ' + x }))
      await pipeline(['j'], (x) => parallel([() => agent('nested', { label: 'nested' })]))
      return null`);
    expect(slots(result)).toEqual({
      'root a': 'a0',
      'root b': 'a1',
      p0: 'par0[0]/a0',
      'p1 x': 'par0[1]/a0',
      'p1 y': 'par0[1]/a1',
      's0 i0': 'pipe0[0].s0/a0',
      's0 i1': 'pipe0[1].s0/a0',
      's0 i2': 'pipe0[2].s0/a0',
      's1 i0': 'pipe0[0].s1/a0',
      's1 i1': 'pipe0[1].s1/a0',
      's1 i2': 'pipe0[2].s1/a0',
      nested: 'pipe1[0].s0/par0[0]/a0',
    });
    const s1 = result.agents.find((a) => a.label === 's1 i2');
    expect(s1).toMatchObject({ path: 'pipe0[2].s1', index: 0 });
  });

  it('puts the calls of a child workflow under wfN', async () => {
    const result = await run("await pipeline(['x'], () => workflow('child'))\nawait workflow('child')\nreturn null", {
      workflows: { child: { script: `${META}\nawait parallel([() => agent('c', { label: 'c' })])` } },
    });
    expect(result.agents.map((a) => a.slot)).toEqual(['pipe0[0].s0/wf0/par0[0]/a0', 'wf0/par0[0]/a0']);
  });

  it('counts occurrences of identical calls within a scope', async () => {
    const result = await run("await agent('same'); await agent('same'); await agent('other'); return null");
    const ids = result.journal.entries.map((e) => e.call.identity);
    expect(ids.map((i) => i.occurrence)).toEqual([0, 1, 0]);
    expect(ids[0]?.contentHash).toBe(ids[1]?.contentHash);
    expect(ids[0]?.key).toBe(`|${ids[0]?.contentHash}#0`);
  });

  it('hashes what changes the work (prompt, model, schema, permissions...), not label or phase', async () => {
    const result = await run(`
      await agent('p', { label: 'one', phase: 'A' })
      await agent('p', { label: 'two', phase: 'B' })
      await agent('p', { model: 'haiku' })
      await agent('p', { dw: { permissions: { mode: 'read-only' } } })
      return null`);
    const hashes = result.journal.entries.map((e) => e.call.identity.contentHash);
    expect(hashes[0]).toBe(hashes[1]);
    expect(new Set(hashes).size).toBe(3);
    expect(hashes[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(sha256('x')).toHaveLength(64);
  });

  it('keeps identities independent of response times', async () => {
    const body = "await pipeline(['a', 'b', 'c'], (x) => agent('audit ' + x), (r, x) => agent('fix ' + x + ' ' + r))\nreturn null";
    const keysWith = async (latency: (prompt: string) => number) => {
      const executor = new FakeExecutor({ latencyMs: (req) => latency(req.prompt), respond: (req) => ({ text: req.prompt.split(' ')[1] ?? '' }) });
      const result = await run(body, { executor });
      return { keys: result.journal.entries.map((e) => e.call.identity.key).sort(), order: result.journal.entries.map((e) => e.call.slot) };
    };
    const first = await keysWith((p) => (p.includes(' a') ? 30 : 2));
    const second = await keysWith((p) => (p.includes(' c') ? 30 : 2));
    expect(first.keys).toEqual(second.keys);
    // The start order did change between the two runs.
    expect(first.order).not.toEqual(second.order);
  });

  it('marks a scope racy when hand-written concurrency makes its order depend on timing', async () => {
    const executor = new FakeExecutor({ latencyMs: (req) => (req.prompt === 'slow' ? 40 : 2) });
    const result = await run(
      `const slow = agent('slow')
      await agent('fast')
      await agent('after')
      await slow
      return null`,
      { executor },
    );
    expect(result.racyScopes).toEqual(['']);
    expect(result.journal.summary?.racyScopes).toEqual(['']);
  });

  it('does not mark parallel(), pipeline() or same-tick concurrency as racy', async () => {
    const executor = new FakeExecutor({ latencyMs: (req) => (req.prompt.endsWith('a') ? 20 : 2) });
    const result = await run(
      `await Promise.all([agent('x a'), agent('x b')])
      await pipeline(['a', 'b'], (x) => agent('s0 ' + x), (r, x) => agent('s1 ' + x))
      await parallel([() => agent('p a'), () => agent('p b')])
      return null`,
      { executor },
    );
    expect(result.racyScopes).toEqual([]);
  });
});

describe('journal interface', () => {
  it('receives identity, path, slot, canWrite and content before the agent runs, then the outcome and the end of the run', async () => {
    const result = await run("await agent('look', { model: 'haiku', dw: { permissions: { mode: 'read-only' } } })\nreturn null");
    const [entry] = result.journal.entries;
    expect(entry?.call).toMatchObject({
      callId: 'a0',
      seq: 0,
      path: '',
      index: 0,
      slot: 'a0',
      canWrite: false,
      label: 'look',
      content: { prompt: 'look', executor: 'fake', protocolVersion: '1', model: 'haiku', permissions: { mode: 'read-only' } },
    });
    expect(entry?.outcome).toMatchObject({ status: 'ok', value: 'fake: look', attempts: 1 });
    expect(result.journal.summary).toEqual({
      runId: result.runId, status: 'completed', racyScopes: [], durationMs: expect.any(Number),
    });
  });

  it('serves a hit without running the agent', async () => {
    const calls: JournalCall[] = [];
    const journal: Journal = {
      async begin(call): Promise<JournalDecision> {
        calls.push(call);
        return call.content.prompt === 'cached' ? { kind: 'hit', outcome: { value: { from: 'journal' } } } : { kind: 'live' };
      },
      async record() {},
      async end() {},
    };
    const executor = new FakeExecutor();
    const result = await run("return [await agent('cached'), await agent('live')]", { executor, journal });
    expect(result.result).toEqual([{ from: 'journal' }, 'fake: live']);
    expect(executor.prompts).toEqual(['live']);
    expect(eventsOf(result.events, 'agent.cached').map((e) => e.call.label)).toEqual(['cached']);
    expect(result.agents.map((a) => a.status)).toEqual(['cached', 'ok']);
  });

  it('lets a hit wait (asynchronous begin)', async () => {
    const journal: Journal = {
      begin: (call) =>
        new Promise((resolve) => setTimeout(() => resolve(call.content.prompt === 'a' ? { kind: 'hit', outcome: { value: 'A' } } : { kind: 'live' }), 10)),
      async record() {},
      async end() {},
    };
    const result = await run("return await parallel([() => agent('a'), () => agent('b')])", { journal });
    expect(result.result).toEqual(['A', 'fake: b']);
  });
});
