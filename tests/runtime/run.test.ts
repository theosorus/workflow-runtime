import { describe, expect, it, vi } from 'vitest';
import { WorkflowError } from '../../src/errors.js';
import { FakeExecutor } from '../../src/executor/fake.js';
import { RunFailedError, runWorkflow } from '../../src/run.js';
import { eventsOf, run, runFailing, script } from '../helpers.js';

describe('events', () => {
  it('stamps every event with run id, sequence and host time, from run.start to run.end', async () => {
    const before = Date.now();
    const result = await run("phase('Scan')\nlog('hello')\nawait agent('a')\nreturn 1");
    const { events } = result;
    expect(events.map((e) => e.type)).toEqual(['run.start', 'phase', 'log', 'agent.start', 'agent.end', 'run.end']);
    expect(events.map((e) => e.seq)).toEqual([0, 1, 2, 3, 4, 5]);
    for (const event of events) {
      expect(event.runId).toBe(result.runId);
      expect(event.executionId).toBe(result.executionId);
      expect(event.ts).toBeGreaterThanOrEqual(before);
    }
    expect(events.map((e) => e.ts)).toEqual([...events.map((e) => e.ts)].sort((a, b) => a - b));
    expect(eventsOf(events, 'run.start')[0]).toMatchObject({ meta: { name: 'test' }, maxAgents: 1000, budget: null, defaultExecutor: 'fake' });
    expect(eventsOf(events, 'phase')[0]).toMatchObject({ title: 'Scan', workflowPath: '' });
    expect(eventsOf(events, 'agent.start')[0]).toMatchObject({ call: { callId: 'a0', slot: 'a0', phase: 'Scan', label: 'a' }, permissions: { mode: 'write' }, canWrite: true });
    expect(eventsOf(events, 'agent.end')[0]).toMatchObject({ status: 'ok', attempts: 1 });
    expect(eventsOf(events, 'run.end')[0]).toMatchObject({ status: 'completed', agentCount: 1 });
  });

  it('survives a listener that throws', async () => {
    const result = await runWorkflow({
      script: script("await agent('a')\nreturn 'done'"),
      executors: [new FakeExecutor()],
      onEvent: () => {
        throw new Error('bad client');
      },
    });
    expect(result.result).toBe('done');
  });
});

describe('run outcome', () => {
  it('ends a workflow with no pending host work at its deadline', async () => {
    const statuses: string[] = [];
    await expect(runWorkflow({
      script: script('return await new Promise(() => {})'),
      executors: [],
      timeoutMs: 10,
      onEvent: (event) => { if (event.type === 'run.end') statuses.push(event.status); },
    })).rejects.toMatchObject({ code: 'RUN_TIMEOUT', status: 'failed' });
    expect(statuses).toEqual(['failed']);
  });

  it('bounds cleanup and reports outstanding writers to the journal', async () => {
    const controller = new AbortController();
    const writer = new FakeExecutor();
    const end = vi.fn(async () => {});
    let finish!: () => void;
    const stopped = new Promise<void>((resolve) => { finish = resolve; });
    writer.run = async () => {
      controller.abort();
      await stopped;
      return { status: 'error', error: { code: 'ABORTED', message: 'stopped' } };
    };
    try {
      await expect(runWorkflow({
        script: script("return await agent('write')"), executors: [writer], signal: controller.signal,
        cleanupTimeoutMs: 10,
        journal: { begin: async () => ({ kind: 'live' }), record: async () => {}, end },
      })).rejects.toMatchObject({ code: 'STOP_UNCONFIRMED', status: 'failed' });
      expect(end).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed', unconfirmed: true }));
    } finally {
      finish();
    }
  });

  it('reports an explicit unconfirmed stop from the harness even inside parallel()', async () => {
    const executor = new FakeExecutor({
      respond: () => ({ status: 'error', error: { code: 'STOP_UNCONFIRMED', message: 'no stop acknowledgement' } }),
    });
    await expect(runWorkflow({
      script: script("return parallel([() => agent('write')])"),
      executors: [executor],
    })).rejects.toMatchObject({
      status: 'failed', code: 'STOP_UNCONFIRMED',
      agents: [expect.objectContaining({ error: expect.objectContaining({ code: 'STOP_UNCONFIRMED' }) })],
    });
  });

  it('retains the runtime code of a script error and reports partial errors as structured issues', async () => {
    const permissionsConfig = { executors: {} };
    const executor = new FakeExecutor();
    const execute = (body: string) => runWorkflow({ script: script(body), executors: [executor], permissionsConfig });
    await expect(execute("return agent('refused')")).rejects.toMatchObject({ code: 'NOT_AUTHORIZED', status: 'failed' });
    const partial = await execute("return parallel([() => agent('refused'), () => 2])");
    expect(partial.result).toEqual([null, 2]);
    expect(partial.issues).toEqual([
      expect.objectContaining({ combinator: 'parallel', path: '', index: 0, error: expect.objectContaining({ code: 'NOT_AUTHORIZED' }) }),
    ]);
    expect(executor.calls).toHaveLength(0);
  });

  it('validates transport output before completing the persisted run', async () => {
    const events: string[] = [];
    const end = vi.fn(async () => {});
    await expect(runWorkflow({
      script: script('return 1n'),
      executors: [],
      journal: { begin: async () => ({ kind: 'live' }), record: async () => {}, end },
      validateResult: () => { throw new WorkflowError('OUTPUT_NOT_SERIALIZABLE', 'unsupported result'); },
      onEvent: (event) => { if (event.type === 'run.end') events.push(event.status); },
    })).rejects.toMatchObject({ code: 'OUTPUT_NOT_SERIALIZABLE', status: 'failed' });
    expect(end).toHaveBeenCalledOnce();
    expect(end.mock.calls[0]).toEqual([expect.objectContaining({ status: 'failed' })]);
    expect(events).toEqual(['failed']);
  });

  it('returns runId, result, usage, logs and agents', async () => {
    const executor = new FakeExecutor({ usage: { input: 3, output: 2, cacheRead: 1, cacheWrite: 0, costUsd: 0.01 } });
    const result = await run("log('x')\nreturn await agent('a')", { executor, runId: 'wf_test' });
    expect(result).toMatchObject({
      runId: 'wf_test',
      result: 'fake: a',
      usage: { input: 3, output: 2, cacheRead: 1, cacheWrite: 0, costUsd: 0.01 },
      logs: ['x'],
      agents: [{ callId: 'a0', status: 'ok', label: 'a', executor: 'fake' }],
    });
  });

  it('fails with RunFailedError when the script throws, keeping logs and agents', async () => {
    const { error, events } = await runFailing("log('before')\nawait agent('a')\nthrow new TypeError('oops')");
    expect(error).toBeInstanceOf(RunFailedError);
    expect(error).toMatchObject({ status: 'failed', code: 'SCRIPT_ERROR', logs: ['before'] });
    expect(error.message).toBe('workflow "test" failed: TypeError: oops');
    expect(error.agents).toHaveLength(1);
    expect(eventsOf(events, 'run.end')[0]).toMatchObject({ status: 'failed', error: { message: 'workflow "test" failed: TypeError: oops' } });
  });

  it('stops on abort: the run rejects, executors see the signal, nothing settles afterwards', async () => {
    const controller = new AbortController();
    const executor = new FakeExecutor({ latencyMs: 5_000 });
    const events: string[] = [];
    const promise = runWorkflow({
      script: script("await agent('long')\nlog('never')\nreturn 1"),
      executors: [executor],
      signal: controller.signal,
      onEvent: (e) => events.push(e.type),
    });
    setTimeout(() => controller.abort(), 20);
    const error = await promise.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RunFailedError);
    expect(error).toMatchObject({ status: 'aborted', code: 'ABORTED' });
    expect(events.at(-1)).toBe('run.end');
    expect(events).not.toContain('log');
    expect(executor.calls[0]?.result).toMatchObject({ status: 'error', error: { code: 'ABORTED' } });
  });

  it('does not evaluate the script when its signal is already aborted', async () => {
    const events: string[] = [];
    await expect(runWorkflow({
      script: script("log('never')"),
      executors: [],
      signal: AbortSignal.abort(),
      onEvent: (event) => events.push(event.type),
    })).rejects.toMatchObject({ status: 'aborted', logs: [] });
    expect(events).toEqual(['run.start', 'run.end']);
  });

  it('emits one failed run.end when closing the journal fails', async () => {
    const end = vi.fn(async () => { throw new WorkflowError('JOURNAL_IO', 'disk full'); });
    const events: string[] = [];
    await expect(runWorkflow({
      script: script('return 1'),
      executors: [],
      journal: { begin: async () => ({ kind: 'live' }), record: async () => {}, end },
      onEvent: (event) => { if (event.type === 'run.end') events.push(event.status); },
    })).rejects.toMatchObject({ status: 'failed', code: 'JOURNAL_IO', message: 'disk full' });
    expect(end).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['failed']);
  });

  it('refuses both or neither of script and scriptPath', async () => {
    await expect(runWorkflow({ executors: [new FakeExecutor()] })).rejects.toMatchObject({ code: 'INVALID_RUN_OPTIONS' });
    await expect(runWorkflow({ script: script(''), scriptPath: 'x.js', executors: [new FakeExecutor()] })).rejects.toMatchObject({
      code: 'INVALID_RUN_OPTIONS',
    });
  });

  it('cancels agents the script left running when it returns', async () => {
    const executor = new FakeExecutor({ latencyMs: (req) => (req.prompt === 'forgotten' ? 5_000 : 1) });
    const result = await run("agent('forgotten')\nreturn await agent('awaited')", { executor });
    expect(result.result).toBe('fake: awaited');
    expect(executor.calls.find((c) => c.request.prompt === 'forgotten')?.result?.status).toBe('error');
  });
});
