import { describe, expect, it } from 'vitest';
import { FakeExecutor } from '../../src/executor/fake.js';
import type { PermissionsConfig } from '../../src/executor/authorization.js';
import { runWorkflow } from '../../src/run.js';
import { eventsOf, run, script } from '../helpers.js';

const TRY = (call: string) => `try { return await ${call} } catch (e) { return e.code + ': ' + e.message }`;

describe('allowed executors and models (D5)', () => {
  it('refuses a disabled executor before launching the agent', async () => {
    const result = await run(TRY("agent('x')"), { permissionsConfig: { executors: { fake: { enabled: false, models: '*' } } } });
    expect(result.result).toBe('NOT_AUTHORIZED: executor "fake" is not enabled in the permissions configuration');
    expect(result.executor.calls).toHaveLength(0);
    expect(eventsOf(result.events, 'agent.start')).toHaveLength(0);
  });

  it('refuses an executor missing from the configuration', async () => {
    const result = await run(TRY("agent('x')"), { permissionsConfig: { executors: {} } });
    expect(result.result).toMatch(/^NOT_AUTHORIZED/);
  });

  it('refuses a model outside the list, accepts one inside', async () => {
    const config: PermissionsConfig = { executors: { fake: { enabled: true, models: ['haiku', 'sonnet'] } } };
    const refused = await run(TRY("agent('x', { model: 'opus' })"), { permissionsConfig: config });
    expect(refused.result).toBe('NOT_AUTHORIZED: model "opus" is not allowed on executor "fake" (allowed: haiku, sonnet)');
    expect(refused.executor.calls).toHaveLength(0);
    const accepted = await run(TRY("agent('x', { model: 'haiku' })"), { permissionsConfig: config });
    expect(accepted.result).toBe('fake: x');
  });

  it("accepts any model with '*'", async () => {
    const result = await run(TRY("agent('x', { model: 'anything' })"), { permissionsConfig: { executors: { fake: { enabled: true, models: '*' } } } });
    expect(result.result).toBe('fake: x');
  });

  it('fails a protected call if the harness reports a different model', async () => {
    const executor = new FakeExecutor({ respond: () => ({ model: 'another-model', usage: { output: 3 } }) });
    const result = await run(TRY("agent('x', { model: 'chosen-model' })"), {
      executor,
      permissionsConfig: { executors: { fake: { enabled: true, models: ['chosen-model'] } } },
    });
    expect(result.result).toBe('NOT_AUTHORIZED: executor "fake" reported an unapproved model "another-model"');
    expect(executor.calls[0]?.request.allowedModels).toEqual(['chosen-model']);
    expect(result.usage.output).toBe(3);
    expect(result.agents[0]?.status).toBe('error');
  });

  it('uses defaultModel for an agent without model, and refuses such an agent without it', async () => {
    const withDefault = await run(TRY("agent('x')"), {
      permissionsConfig: { executors: { fake: { enabled: true, models: ['haiku'], defaultModel: 'haiku' } } },
    });
    expect(withDefault.result).toBe('fake: x');
    expect(withDefault.executor.calls[0]?.request.model).toBe('haiku');
    const withoutDefault = await run(TRY("agent('x')"), { permissionsConfig: { executors: { fake: { enabled: true, models: ['haiku'] } } } });
    expect(withoutDefault.result).toMatch(/^NOT_AUTHORIZED: executor "fake" only allows models \[haiku\]/);
  });

  it('applies to dw.executor too', async () => {
    const result = await runWorkflow({
      script: script(TRY("agent('x', { dw: { executor: 'other' } })")),
      executors: [new FakeExecutor(), new FakeExecutor({ id: 'other' })],
      defaultExecutor: 'fake',
      permissionsConfig: { executors: { fake: { enabled: true, models: '*' }, other: { enabled: false, models: '*' } } },
    });
    expect(result.result).toMatch(/^NOT_AUTHORIZED: executor "other"/);
  });

  it('allows everything registered without a configuration', async () => {
    const result = await run(TRY("agent('x', { model: 'whatever' })"));
    expect(result.result).toBe('fake: x');
  });

  it.each([
    ['a non-boolean enabled', { executors: { fake: { enabled: 'yes', models: '*' } } }],
    ['invalid models', { executors: { fake: { enabled: true, models: 'all' } } }],
    ['a defaultModel outside the list', { executors: { fake: { enabled: true, models: ['a'], defaultModel: 'b' } } }],
    ['no executors map', {}],
  ])('rejects a configuration with %s', async (_what, config) => {
    await expect(
      runWorkflow({ script: script('return 1'), executors: [new FakeExecutor()], permissionsConfig: config as unknown as PermissionsConfig }),
    ).rejects.toMatchObject({ code: 'INVALID_RUN_OPTIONS' });
  });
});
