import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FakeExecutor } from '../../src/executor/fake.js';
import { runWorkflow } from '../../src/run.js';
import { META, run, script, withTempDir } from '../helpers.js';

const CHILD = `${META}
const out = []
for (const item of args.items) out.push(await agent('child ' + item))
return { out, spent: budget.spent() }`;

describe('workflow()', () => {
  it('runs a named workflow inline with its args and returns its result', async () => {
    const result = await run("const r = await workflow('child', { items: ['a', 'b'] })\nreturn r.out", { workflows: { child: { script: CHILD } } });
    expect(result.result).toEqual(['fake: child a', 'fake: child b']);
  });

  it('runs a script file given as { scriptPath }, relative to the parent script', async () => {
    await withTempDir(async (dir) => {
      await writeFile(join(dir, 'child.js'), CHILD);
      await writeFile(join(dir, 'parent.js'), script("return (await workflow({ scriptPath: './child.js' }, { items: ['x'] })).out"));
      const result = await runWorkflow({ scriptPath: join(dir, 'parent.js'), executors: [new FakeExecutor()] });
      expect(result.result).toEqual(['fake: child x']);
    });
  });

  it('shares the budget with the parent', async () => {
    const executor = new FakeExecutor({ usage: { output: 5 } });
    const result = await run("await agent('p')\nconst r = await workflow('child', { items: ['a'] })\nreturn [r.spent, budget.spent()]", {
      executor,
      budget: 1000,
      workflows: { child: { script: CHILD } },
    });
    expect(result.result).toEqual([10, 10]);
  });

  it('shares the agent counter with the parent', async () => {
    const result = await run("await agent('p')\ntry { await workflow('child', { items: ['a', 'b'] }) } catch (e) { return e.message }", {
      maxAgents: 2,
      workflows: { child: { script: CHILD } },
    });
    expect(result.result).toContain('WorkflowAgentCapError');
    expect(result.executor.calls).toHaveLength(2);
  });

  it('allows one level of nesting only', async () => {
    const nested = `${META}\ntry { await workflow('child', { items: [] }) } catch (e) { return e.code + ': ' + e.message }`;
    const result = await run("return await workflow('nested')", { workflows: { nested: { script: nested }, child: { script: CHILD } } });
    expect(result.result).toMatch(/^WORKFLOW_NESTING: workflow\(\) cannot be called from within a child workflow/);
  });

  it('throws on an unknown name, an unreadable scriptPath and a child syntax error', async () => {
    const result = await run(
      `const out = []
      try { await workflow('missing') } catch (e) { out.push(e.code) }
      try { await workflow({ scriptPath: '/nonexistent/child.js' }) } catch (e) { out.push(e.code) }
      try { await workflow('broken') } catch (e) { out.push(e.code) }
      return out`,
      { workflows: { broken: { script: `${META}\nconst = 1` } } },
    );
    expect(result.result).toEqual(['WORKFLOW_NOT_FOUND', 'WORKFLOW_NOT_FOUND', 'SCRIPT_SYNTAX']);
  });

  it('propagates an error thrown by the child', async () => {
    const result = await run("try { await workflow('bad') } catch (e) { return e.message }", {
      workflows: { bad: { script: `${META}\nthrow new Error('child failed')` } },
    });
    expect(result.result).toBe('workflow "test" failed: Error: child failed');
  });

  it('gives the child its own realm', async () => {
    const result = await run("globalThis.leak = 1\nreturn await workflow('peek')", {
      workflows: { peek: { script: `${META}\nreturn typeof globalThis.leak` } },
    });
    expect(result.result).toBe('undefined');
  });
});
