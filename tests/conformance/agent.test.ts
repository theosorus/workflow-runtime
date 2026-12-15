import { describe, expect, it } from 'vitest';
import { FakeExecutor } from '../../src/executor/fake.js';
import { runWorkflow } from '../../src/run.js';
import { eventsOf, run, runFailing } from '../helpers.js';

const SCHEMA = "{ type: 'object', required: ['files'], properties: { files: { type: 'array', items: { type: 'string' } } } }";

describe('agent() without schema', () => {
  it('returns the final text of the agent', async () => {
    const executor = new FakeExecutor({ respond: () => ({ text: 'the answer' }) });
    const result = await run("return await agent('question')", { executor });
    expect(result.result).toBe('the answer');
  });

  it('sends prompt, options, label and phase to the executor', async () => {
    const executor = new FakeExecutor();
    await run(
      `phase('Scan')
      await agent('first   prompt\\n\\nwith   spaces ' + 'x'.repeat(80))
      await agent('second', { label: 'L', phase: 'Custom', model: 'haiku', effort: 'low', agentType: 'Explore' })
      await agent('third', { effort: 3 })
      await agent('fourth', { effort: 'extreme' })
      return null`,
      { executor, cwd: process.cwd() },
    );
    const [first, second, third, fourth] = executor.calls.map((c) => c.request);
    expect(first).toMatchObject({ label: `first prompt with spaces ${'x'.repeat(35)}`, phase: 'Scan', cwd: process.cwd() });
    expect(first?.label).toHaveLength(60);
    expect(first?.model).toBeUndefined();
    expect(second).toMatchObject({ prompt: 'second', label: 'L', phase: 'Custom', model: 'haiku', effort: 'low', agentType: 'Explore' });
    expect(third?.effort).toBe(3);
    // An unknown effort falls back to the default instead of failing.
    expect(fourth?.effort).toBeUndefined();
  });

  it('does not take the model from meta.phases[].model (display only)', async () => {
    const executor = new FakeExecutor();
    const result = await runWorkflow({
      script: "export const meta = { name: 'n', description: 'd', phases: [{ title: 'Scan', model: 'opus' }] }\nphase('Scan')\nreturn await agent('x')",
      executors: [executor],
    });
    expect(result.result).toBe('fake: x');
    expect(executor.calls[0]?.request.phase).toBe('Scan');
    expect(executor.calls[0]?.request.model).toBeUndefined();
  });

  it('ignores unknown Claude Code options such as stallMs', async () => {
    const result = await run("return await agent('x', { stallMs: 1000, somethingNew: true })");
    expect(result.result).toBe('fake: x');
  });

  it('returns null when the agent is skipped', async () => {
    const executor = new FakeExecutor({ respond: () => ({ status: 'skipped' }) });
    const result = await run("return await agent('x')", { executor });
    expect(result.result).toBeNull();
    expect(eventsOf(result.events, 'agent.end')[0]?.status).toBe('skipped');
  });

  it('returns null after a terminal error, and reports it', async () => {
    const executor = new FakeExecutor({ respond: () => ({ status: 'error', error: { message: 'API overloaded' } }) });
    const result = await run("return await agent('x')", { executor });
    expect(result.result).toBeNull();
    const [error] = eventsOf(result.events, 'agent.error');
    expect(error).toMatchObject({ thrown: false, error: { message: 'API overloaded' } });
    expect(result.agents[0]?.status).toBe('error');
  });

  it('returns null when the executor itself throws', async () => {
    const executor = new FakeExecutor({ respond: () => ({ throw: new Error('adapter crashed') }) });
    const result = await run("return await agent('x')", { executor });
    expect(result.result).toBeNull();
    expect(eventsOf(result.events, 'agent.error')[0]?.error.message).toBe('adapter crashed');
  });

  it('throws on a prompt that is not a string', async () => {
    const result = await run("try { await agent(42) } catch (e) { return e.name + ': ' + e.message }");
    expect(result.result).toBe('TypeError: agent() expects a prompt string as its first argument');
  });

  it("accepts only isolation 'worktree'", async () => {
    const result = await run(`
      const out = []
      try { await agent('x', { isolation: 'remote' }) } catch (e) { out.push(e.message) }
      try { await agent('x', { isolation: 'sandbox' }) } catch (e) { out.push(e.message) }
      return out`);
    expect(result.result).toEqual(["agent({isolation:'remote'}) is not available", 'agent({isolation}) only accepts \'worktree\', got "sandbox"']);
    expect(result.executor.calls).toHaveLength(0);
  });

  it('throws when the executor reports at run time that it cannot honour the agentType', async () => {
    const executor = new FakeExecutor({
      respond: (req) => (req.agentType === 'Unknown' ? { status: 'error', error: { code: 'CAPABILITY', message: 'unknown agentType "Unknown"' } } : undefined),
    });
    const result = await run("try { await agent('x', { agentType: 'Unknown' }); return 'null' } catch (e) { return e.code + ': ' + e.message }", { executor });
    expect(result.result).toBe('CAPABILITY: unknown agentType "Unknown"');
  });

  it('refuses an agentType the executor cannot run, before launching it', async () => {
    const executor = new FakeExecutor({ capabilities: { agentType: false } });
    const result = await run("try { await agent('x', { agentType: 'Explore' }) } catch (e) { return e.code }", { executor });
    expect(result.result).toBe('CAPABILITY');
    expect(executor.calls).toHaveLength(0);
  });
});

describe('agent() with schema', () => {
  it('returns the validated object (native structured output)', async () => {
    const executor = new FakeExecutor({ respond: () => ({ structured: { files: ['a.ts'] } }) });
    const result = await run(`return await agent('list', { schema: ${SCHEMA} })`, { executor });
    expect(result.result).toEqual({ files: ['a.ts'] });
    expect(executor.calls[0]?.request.schema).toEqual({ type: 'object', required: ['files'], properties: { files: { type: 'array', items: { type: 'string' } } } });
    // The executor guarantees the schema: the prompt is left alone.
    expect(executor.calls[0]?.request.prompt).toBe('list');
  });

  it('throws, not null, when a native executor returns no valid structured output', async () => {
    const executor = new FakeExecutor({ respond: () => ({ structured: { files: 'nope' } }) });
    const result = await run(`try { await agent('list', { schema: ${SCHEMA} }); return 'no throw' } catch (e) { return e.code + ' ' + e.message }`, { executor });
    expect(result.result).toMatch(/^STRUCTURED_OUTPUT .*must be array/);
    expect(executor.calls).toHaveLength(1);
    expect(eventsOf(result.events, 'agent.error')[0]?.thrown).toBe(true);
  });

  it('validates and relaunches with the error message when the executor has no native support', async () => {
    let attempt = 0;
    const executor = new FakeExecutor({
      capabilities: { structuredOutput: 'none' },
      respond: () => {
        attempt++;
        if (attempt === 1) return { text: 'not json at all' };
        if (attempt === 2) return { text: '{"files": 3}' };
        return { text: 'Here it is:\n```json\n{"files": ["b.ts"]}\n```' };
      },
    });
    const result = await run(`return await agent('list', { schema: ${SCHEMA} })`, { executor });
    expect(result.result).toEqual({ files: ['b.ts'] });
    expect(executor.calls.map((c) => c.ctx.attempt)).toEqual([1, 2, 3]);
    const [first, second, third] = executor.prompts;
    expect(first).toContain('list');
    expect(first).toContain('JSON Schema');
    expect(second).toContain('rejected: no JSON object found');
    expect(third).toContain('must be array');
    expect(result.agents[0]?.attempts).toBe(3);
  });

  it('throws after 5 failed attempts', async () => {
    const executor = new FakeExecutor({ capabilities: { structuredOutput: 'none' }, respond: () => ({ text: '{"files": 1}' }) });
    const result = await run(`try { await agent('list', { schema: ${SCHEMA} }); return 'no throw' } catch (e) { return e.message }`, { executor });
    expect(result.result).toMatch(/retry cap \(5\) exceeded/);
    expect(executor.calls).toHaveLength(5);
  });

  it('counts every attempt in the usage', async () => {
    const executor = new FakeExecutor({
      capabilities: { structuredOutput: 'none' },
      usage: { output: 10 },
      respond: (_req, ctx) => ({ text: ctx.attempt < 2 ? 'bad' : '{"files": []}' }),
    });
    const result = await run(`await agent('list', { schema: ${SCHEMA} }); return budget.spent()`, { executor });
    expect(result.result).toBe(20);
    expect(result.usage.output).toBe(20);
  });

  it.each([
    ['a non-object root', "{ type: 'array', items: { type: 'string' } }"],
    ['a required key missing from properties', "{ type: 'object', required: ['x'], properties: {} }"],
    ['a malformed schema', "{ type: 'object', properties: { x: { type: 'nope' } } }"],
    ['a misspelled constraint', "{ type: 'object', properties: { count: { type: 'integer', mininum: 10 } } }"],
    ['a schema that is not an object', "'object'"],
  ])('throws on an invalid schema: %s', async (_what, schema) => {
    const executor = new FakeExecutor();
    const result = await run(`try { await agent('x', { schema: ${schema} }); return 'no throw' } catch (e) { return e.name + ' ' + e.code }`, { executor });
    expect(result.result).toBe('TypeError INVALID_SCHEMA');
    expect(executor.calls).toHaveLength(0);
  });

  it('accepts real-world schema keywords (description, format)', async () => {
    const executor = new FakeExecutor({ respond: () => ({ structured: { url: 'not checked' } }) });
    const result = await run(
      "return await agent('x', { schema: { type: 'object', description: 'd', required: ['url'], properties: { url: { type: 'string', format: 'uri', description: 'u' } } } })",
      { executor },
    );
    expect(result.result).toEqual({ url: 'not checked' });
  });

  it('fails the whole run when a schema agent throws at the top level', async () => {
    const executor = new FakeExecutor({ respond: () => ({ structured: {} }) });
    const { error } = await runFailing(`await agent('x', { schema: ${SCHEMA} })`, { executor });
    expect(error.status).toBe('failed');
    expect(error.message).toContain('structured output');
  });
});
