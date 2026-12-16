import { describe, expect, it } from 'vitest';
import { FakeExecutor } from '../../src/executor/fake.js';
import { runWorkflow } from '../../src/run.js';
import { run, script } from '../helpers.js';

describe('agent({ dw }) extensions (D19)', () => {
  it.each([
    ['an unknown key under dw', "{ dw: { harness: 'x' } }", 'unknown option dw.harness (known: executor, permissions, skills, mcpServers)'],
    ['an unknown key under dw.permissions', "{ dw: { permissions: { mode: 'write', sandbox: true } } }", 'unknown option dw.permissions.sandbox (known: mode, tools)'],
    ['an unknown key under dw.permissions.tools', "{ dw: { permissions: { tools: { only: [] } } } }", 'unknown option dw.permissions.tools.only (known: allow, deny)'],
    ['an invalid mode', "{ dw: { permissions: { mode: 'admin' } } }", 'dw.permissions.mode must be \'read-only\' or \'write\', got "admin"'],
    ['a non-array tool list', "{ dw: { permissions: { tools: { allow: 'Read' } } } }", 'dw.permissions.tools.allow must be an array of tool names'],
    ['a non-string executor', '{ dw: { executor: 3 } }', 'dw.executor must be the id of a registered executor'],
    ['a non-array skill list', "{ dw: { skills: 'guide' } }", 'dw.skills must be an array of names'],
    ['a non-string MCP name', '{ dw: { mcpServers: [1] } }', 'dw.mcpServers must be an array of names'],
  ])('refuses %s before launching the agent', async (_what, options, message) => {
    const result = await run(`try { await agent('x', ${options}); return 'ran' } catch (e) { return e.code + ': ' + e.message }`);
    expect(result.result).toBe(`INVALID_OPTION: ${message}`);
    expect(result.executor.calls).toHaveLength(0);
  });

  it("defaults to permissions { mode: 'write' } and passes requested permissions to the executor", async () => {
    const executor = new FakeExecutor();
    await run(
      `await agent('a')
      await agent('b', { dw: { permissions: { mode: 'read-only', tools: { allow: ['Read', 'Grep'], deny: ['Bash'] } } } })
      return null`,
      { executor },
    );
    expect(executor.calls.map((c) => c.request.permissions)).toEqual([
      { mode: 'write' },
      { mode: 'read-only', tools: { allow: ['Read', 'Grep'], deny: ['Bash'] } },
    ]);
  });

  it('selects the executor with dw.executor, and the default executor otherwise', async () => {
    const one = new FakeExecutor({ id: 'one' });
    const two = new FakeExecutor({ id: 'two' });
    const result = await runWorkflow({
      script: script("return [await agent('a'), await agent('b', { dw: { executor: 'two' } })]"),
      executors: [one, two],
      defaultExecutor: 'one',
    });
    expect(result.result).toEqual(['fake: a', 'fake: b']);
    expect(one.prompts).toEqual(['a']);
    expect(two.prompts).toEqual(['b']);
    expect(result.agents.map((a) => a.executor)).toEqual(['one', 'two']);
  });

  it('throws for an unknown executor, and when no default can be chosen', async () => {
    const result = await runWorkflow({
      script: script(`const out = []
        try { await agent('a', { dw: { executor: 'nope' } }) } catch (e) { out.push(e.code) }
        try { await agent('b') } catch (e) { out.push(e.code) }
        return out`),
      executors: [new FakeExecutor({ id: 'one' }), new FakeExecutor({ id: 'two' })],
    });
    expect(result.result).toEqual(['UNKNOWN_EXECUTOR', 'NO_EXECUTOR']);
  });

  it('refuses a default executor that is not registered', async () => {
    await expect(runWorkflow({ script: script('return 1'), executors: [new FakeExecutor()], defaultExecutor: 'other' })).rejects.toMatchObject({
      code: 'INVALID_RUN_OPTIONS',
    });
  });

  it('leaves the Claude Code options unchanged next to dw', async () => {
    const executor = new FakeExecutor();
    await run("await agent('x', { model: 'opus', effort: 'high', label: 'L', dw: { executor: 'fake' } })\nreturn null", { executor });
    expect(executor.calls[0]?.request).toMatchObject({ model: 'opus', effort: 'high', label: 'L' });
  });
});
