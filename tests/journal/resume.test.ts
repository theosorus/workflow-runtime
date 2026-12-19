import { readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { RunEvent } from '../../src/events/types.js';
import { FakeExecutor, type FakeExecutorOptions } from '../../src/executor/fake.js';
import { FileJournal } from '../../src/journal/file-journal.js';
import { readJournal } from '../../src/journal/format.js';
import { inspectWorkflowRun } from '../../src/journal/inspect.js';
import type { JournalRunInfo, JournalRunSummary, RerunInfo } from '../../src/journal/types.js';
import { RunFailedError, runWorkflow, type RunResult, type RunWorkflowOptions } from '../../src/run.js';
import { eventsOf, script, withTempDir } from '../helpers.js';
import { SHAPES, shapeScript, simExecutor } from './sim.js';

const RO = "{ dw: { permissions: { mode: 'read-only' } } }";

/** Answers "R:<prompt>" so that a result changes when its prompt changes. */
function echo(options: FakeExecutorOptions = {}): FakeExecutor {
  return new FakeExecutor({ respond: (req) => ({ text: `R:${req.prompt}`, usage: { output: 5 } }), ...options });
}

interface Pass extends RunResult {
  executor: FakeExecutor;
  events: RunEvent[];
}

async function pass(dir: string, body: string, options: Partial<RunWorkflowOptions> & { executor?: FakeExecutor } = {}): Promise<Pass> {
  const { executor = echo(), ...rest } = options;
  const events: RunEvent[] = [];
  const result = await runWorkflow({ script: script(body), executors: [executor], journalDir: dir, onEvent: (e) => events.push(e), ...rest });
  return { ...result, executor, events };
}

function reruns(events: RunEvent[]): Record<string, RerunInfo | undefined> {
  return Object.fromEntries(eventsOf(events, 'agent.start').map((e) => [e.call.label, e.rerun]));
}

function cachedLabels(events: RunEvent[]): string[] {
  return eventsOf(events, 'agent.cached').map((e) => e.call.label);
}

async function lines(dir: string, runId: string): Promise<Record<string, unknown>[]> {
  const text = await readFile(join(dir, runId, 'journal.jsonl'), 'utf8');
  return text
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe('journal file', () => {
  it('writes generation, started, result and end lines in format dw-journal/1', async () => {
    await withTempDir(async (dir) => {
      const first = await pass(dir, `const plan = await agent('plan', ${RO})\nreturn await agent('apply ' + plan)`, { runId: 'wf_journal1' });
      expect(first.journal).toEqual({ path: join(dir, 'wf_journal1', 'journal.jsonl'), generation: 0 });
      const all = await lines(dir, 'wf_journal1');
      expect(all.map((l) => l['type'])).toEqual(['generation', 'started', 'result', 'started', 'result', 'end']);
      expect(all[0]).toMatchObject({ format: 'dw-journal/1', runId: 'wf_journal1', generation: 0, workflow: 'test' });
      expect(all[0]?.['scriptHash']).toMatch(/^[0-9a-f]{64}$/);
      expect(all[1]).toMatchObject({ seq: 0, callId: 'a0', path: '', slot: 'a0', occurrence: 0, canWrite: false, label: 'plan', content: { prompt: 'plan' } });
      expect(all[1]?.['key']).toBe(`|${all[1]?.['contentHash'] as string}#0`);
      expect(all[2]).toMatchObject({ seq: 0, status: 'ok', value: 'R:plan', usage: { output: 5 }, attempts: 1 });
      expect(all[3]).toMatchObject({ seq: 1, slot: 'a1', canWrite: true });
      // Outside a Git repository the context cannot move: the end matches the start.
      expect(all[5]).toEqual({
        type: 'end', status: 'completed', racyScopes: [], contextKey: all[0]?.['contextKey'], durationMs: expect.any(Number),
      });
      const mode = (await stat(join(dir, 'wf_journal1', 'journal.jsonl'))).mode & 0o777;
      expect(mode).toBe(0o600);
    });
  });

  it('records racy scopes, including parallel() ids allocated in an order that depends on timing', async () => {
    await withTempDir(async (dir) => {
      let releaseA!: () => void;
      const beforeA = new Promise<void>((resolve) => { releaseA = resolve; });
      const executor = echo({
        async respond({ prompt }) {
          if (prompt === 'a') await beforeA;
          if (prompt === 'pb') releaseA();
          return { text: `R:${prompt}`, usage: { output: 5 } };
        },
      });
      const result = await pass(
        dir,
        `return await Promise.all([
          (async () => { await agent('a', ${RO}); return parallel([() => agent('pa', ${RO})]) })(),
          (async () => { await agent('b', ${RO}); return parallel([() => agent('pb', ${RO})]) })(),
        ])`,
        { executor, runId: 'wf_racy', timeoutMs: 2000 },
      );
      expect(result.racyScopes).toEqual(['']);
      // 'b' finished first, so its parallel() got the id par0.
      expect(Object.fromEntries(result.agents.map((a) => [a.label, a.slot]))).toMatchObject({ pa: 'par1[0]/a0', pb: 'par0[0]/a0' });
      const all = await lines(dir, 'wf_racy');
      expect(all.filter((l) => l['type'] === 'racy')).toEqual([{ type: 'racy', path: '' }]);
    });
  });

  it('does not record a result for agents cancelled when the run ends', async () => {
    await withTempDir(async (dir) => {
      const executor = echo({ latencyMs: (req) => (req.prompt === 'forgotten' ? 5_000 : 1) });
      await pass(dir, "agent('forgotten')\nreturn await agent('awaited')", { executor, runId: 'wf_forgot' });
      await new Promise((r) => setTimeout(r, 20));
      const all = await lines(dir, 'wf_forgot');
      const started = all.filter((l) => l['type'] === 'started').map((l) => l['label']);
      const results = all.filter((l) => l['type'] === 'result').map((l) => l['seq']);
      expect(started).toEqual(['forgotten', 'awaited']);
      expect(results).toEqual([1]);
      expect(all.at(-1)).toMatchObject({ type: 'end', status: 'completed' });
      const resumed = await pass(dir, "agent('forgotten')\nreturn await agent('awaited')", { runId: 'wf_forgot', resumeFrom: 'wf_forgot' });
      expect(reruns(resumed.events)['forgotten']?.reason).toBe('unfinished');
    });
  });

  it('refuses a fresh run over an existing journal, and resumes that are missing, locked or unreadable', async () => {
    await withTempDir(async (dir) => {
      await pass(dir, "return await agent('x')", { runId: 'wf_taken' });
      await expect(pass(dir, "return await agent('x')", { runId: 'wf_taken' })).rejects.toMatchObject({ code: 'INVALID_RUN_OPTIONS' });
      await expect(pass(dir, "return await agent('x')", { resumeFrom: 'wf_nothing' })).rejects.toMatchObject({ code: 'JOURNAL_NOT_FOUND' });
      await expect(pass(dir, "return await agent('x')", { resumeFrom: 'wf_taken', runId: 'wf_other' })).rejects.toMatchObject({
        code: 'INVALID_RUN_OPTIONS',
      });
      await expect(
        runWorkflow({ script: script("return await agent('x')"), executors: [echo()], resumeFrom: 'wf_taken' }),
      ).rejects.toMatchObject({ code: 'INVALID_RUN_OPTIONS' });
      await expect(pass(dir, 'return 1', { resumeFrom: '../escape' })).rejects.toMatchObject({ code: 'INVALID_RUN_OPTIONS' });

      // A run in progress holds the lock.
      const controller = new AbortController();
      let opened: () => void = () => undefined;
      const journalOpen = new Promise<void>((resolve) => (opened = resolve));
      const running = runWorkflow({
        script: script("return await agent('long')"),
        executors: [echo({ latencyMs: 5_000 })],
        journalDir: dir,
        runId: 'wf_busy',
        signal: controller.signal,
        onEvent: (e) => {
          if (e.type === 'run.start') opened();
        },
      }).catch((e: unknown) => e);
      await journalOpen;
      await expect(pass(dir, "return await agent('long')", { resumeFrom: 'wf_busy' })).rejects.toMatchObject({ code: 'JOURNAL_LOCKED' });
      controller.abort();
      expect(await running).toBeInstanceOf(RunFailedError);

      // An invalid line that is not the last one makes the journal unusable.
      const file = join(dir, 'wf_taken', 'journal.jsonl');
      const text = await readFile(file, 'utf8');
      const parts = text.split('\n');
      parts.splice(1, 0, '{"type":"started"');
      await writeFile(file, parts.join('\n'));
      await expect(pass(dir, "return await agent('x')", { resumeFrom: 'wf_taken' })).rejects.toMatchObject({ code: 'JOURNAL_FORMAT' });
      await writeFile(file, text.replace('dw-journal/1', 'dw-journal/9'));
      await expect(pass(dir, "return await agent('x')", { resumeFrom: 'wf_taken' })).rejects.toMatchObject({ code: 'JOURNAL_FORMAT' });
    });
  });

  it('fails the run when the journal cannot record that an agent starts', async () => {
    const executor = echo();
    const error = await runWorkflow({
      script: script("return await agent('x')"),
      executors: [executor],
      journal: {
        begin: async () => ({ kind: 'live' }),
        start: async () => {
          throw new Error('disk full');
        },
        record: async () => {},
        end: async () => {},
      },
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RunFailedError);
    expect(error).toMatchObject({ status: 'failed', code: 'JOURNAL_IO' });
    expect((error as Error).message).toContain('disk full');
    expect(executor.calls).toHaveLength(0);
  });

  it('allows a single owner when several resumes encounter an abandoned lock', async () => {
    await withTempDir(async (dir) => {
      const runId = 'wf_abandoned';
      await pass(dir, 'return 1', { runId });
      const lockDir = join(dir, runId, 'locks');
      await writeFile(join(lockDir, '1'), '2147483647');
      const journals = Array.from({ length: 8 }, () => new FileJournal({ dir, runId, resume: true }));
      const run = { workflow: 'test', runId, scriptHash: '', probe: { busy: () => false, onIdle: () => () => {} } };
      const outcomes = await Promise.allSettled(journals.map((journal) => journal.open(run)));
      try {
        expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
        for (const outcome of outcomes) {
          if (outcome.status === 'rejected') expect(outcome.reason).toMatchObject({ code: 'JOURNAL_LOCKED' });
        }
      } finally {
        await Promise.all(journals.map((journal) => journal.end({ runId, status: 'completed', racyScopes: [] })));
      }
      expect((await pass(dir, 'return 1', { resumeFrom: runId })).journal?.generation).toBe(2);
      expect((await readdir(lockDir)).sort()).toEqual(['0', '1', '2', '3']);
    });
  });

  it('resumes a journal with an abandoned lock from the earlier format', async () => {
    await withTempDir(async (dir) => {
      const runId = 'wf_legacy_lock';
      await pass(dir, 'return 1', { runId });
      const lock = join(dir, runId, 'lock');
      await writeFile(lock, JSON.stringify({ pid: process.pid }));
      await expect(pass(dir, 'return 1', { resumeFrom: runId })).rejects.toMatchObject({ code: 'JOURNAL_LOCKED' });
      await writeFile(lock, JSON.stringify({ pid: 0x7fffffff }));
      expect((await pass(dir, 'return 1', { resumeFrom: runId })).journal?.generation).toBe(1);
    });
  });

  it('holds the lock while a cancelled executor cleans up', async () => {
    await withTempDir(async (dir) => {
      const runId = 'wf_cancelling';
      const controller = new AbortController();
      let notifyCancellation!: () => void;
      const cancelled = new Promise<void>((resolve) => { notifyCancellation = resolve; });
      let finishCleanup!: () => void;
      const cleaned = new Promise<void>((resolve) => { finishCleanup = resolve; });
      const executor = echo();
      executor.run = async ({ signal }) => {
        signal.addEventListener('abort', notifyCancellation, { once: true });
        controller.abort();
        await cleaned;
        return { status: 'error', error: { code: 'ABORTED', message: 'aborted' } };
      };
      const body = "return await agent('work')";
      const running = pass(dir, body, { runId, signal: controller.signal, executor }).catch((error: unknown) => error);
      await cancelled;
      try {
        await expect(pass(dir, body, { resumeFrom: runId })).rejects.toMatchObject({ code: 'JOURNAL_LOCKED' });
      } finally {
        finishCleanup();
        expect(await running).toMatchObject({ status: 'aborted' });
      }
      expect((await pass(dir, body, { resumeFrom: runId })).result).toBe('R:work');
    });
  });

  it('records an unconfirmed stop and requires acknowledgement to resume', async () => {
    await withTempDir(async (dir) => {
      const runId = 'wf_stop_confirmation';
      const run = { workflow: 'test', runId, scriptHash: 'hash', probe: { busy: () => false, onIdle: () => () => {} } };
      const journal = new FileJournal({ dir, runId });
      const opened = await journal.open(run);
      await journal.end({ runId, status: 'aborted', racyScopes: [], unconfirmed: true });
      expect((await readJournal(opened.path)).generations[0]?.unconfirmed).toBe(true);
      await expect(new FileJournal({ dir, runId, resume: true }).open(run)).rejects.toMatchObject({ code: 'STOP_UNCONFIRMED' });
      const acknowledged = new FileJournal({ dir, runId, resume: true, acknowledgeUnconfirmed: true });
      expect((await acknowledged.open(run)).generation).toBe(1);
      await acknowledged.end({ runId, status: 'completed', racyScopes: [] });
      expect((await readJournal(opened.path)).generations.map((generation) => generation.unconfirmed)).toEqual([true, undefined]);
    });
  });
});

describe('resume (D15)', () => {
  it('never carries results across an execution context change, including a legacy run with no context key', async () => {
    await withTempDir(async (dir) => {
      const runId = 'wf_context';
      const run = (resume: boolean, contextKey?: string) => {
        const executor = echo();
        const journal = new FileJournal({ dir, runId, resume });
        const open = journal.open.bind(journal);
        const end = journal.end.bind(journal);
        journal.open = ({ contextKey: _ignored, ...info }: JournalRunInfo) =>
          open({ ...info, ...(contextKey === undefined ? {} : { contextKey }) });
        journal.end = ({ contextKey: _ended, ...summary }: JournalRunSummary) =>
          end({ ...summary, ...(contextKey === undefined ? {} : { contextKey }) });
        return runWorkflow({ script: script(`return await agent('read', ${RO})`), executors: [executor], journal });
      };
      await run(false);
      const migrated = await run(true, 'workspace-a');
      expect(migrated.agents[0]?.status).toBe('ok');
      expect(migrated.journal?.resumed).toEqual({ fromGeneration: 0, entries: 0, discarded: { reason: 'context-changed', entries: 1 } });
      expect((await run(true, 'workspace-a')).agents[0]?.status).toBe('cached');
      expect((await run(true, 'workspace-b')).agents[0]?.status).toBe('ok');
      expect((await run(true, 'workspace-b')).agents[0]?.status).toBe('cached');
      const state = await readJournal(join(dir, runId, 'journal.jsonl'));
      expect(state.generations.map((generation) => generation.contextKey)).toEqual([undefined, 'workspace-a', 'workspace-a', 'workspace-b', 'workspace-b']);
      expect(state.entries.map((call) => call.generation)).toEqual([3]);
    });
  });

  it('reruns a reader that overlapped a changed writer, even if the reader started first', async () => {
    await withTempDir(async (dir) => {
      const runId = 'wf_overlapping';
      const body = `return await parallel([
        () => agent('read', ${RO}),
        () => agent('write ' + args.value),
      ])`;
      const executor = () => {
        let written = '';
        let release!: () => void;
        const ready = new Promise<void>((resolve) => { release = resolve; });
        return new FakeExecutor({
          async respond({ prompt }) {
            if (prompt === 'read') await ready;
            else {
              written = prompt.slice('write '.length);
              release();
            }
            return { text: written };
          },
        });
      };
      const run = (value: string, resume = false) => pass(dir, body, {
        args: { value }, executor: executor(), runId, concurrency: 2, ...(resume ? { resumeFrom: runId } : {}),
      });
      expect((await run('old')).result).toEqual(['old', 'old']);
      const original = await readJournal(join(dir, runId, 'journal.jsonl'));
      expect(original.entries.map((entry) => entry.label)).toEqual(['read', 'write old']);
      expect(original.entries[0]?.resultLine).toBeGreaterThan(original.entries[1]?.startLine ?? Infinity);
      expect(cachedLabels((await run('old', true)).events)).toHaveLength(2);

      const changed = await run('new', true);
      expect(changed.result).toEqual(['new', 'new']);
      expect(reruns(changed.events)['read']).toMatchObject({ reason: 'after-writer', barrier: { reason: 'overlap', label: 'write old' } });
      const replayed = await run('new', true);
      expect(replayed.result).toEqual(['new', 'new']);
      expect(replayed.executor.prompts).toEqual([]);
    });
  });

  it('keeps permission gaps with their original saved outcome, including on a second resume', async () => {
    await withTempDir(async (dir) => {
      const body = "await agent('read', " + RO + "); return await agent('other')";
      const runId = 'wf_limits';
      const reported = [{ kind: 'tool-lists' as const, message: 'Limite initiale', tools: ['read'] }];
      const first = await pass(dir, body, { runId, executor: echo({
        plan: ({ permissions }) => ({ readOnly: true, gaps: permissions.mode === 'read-only' ? reported : [] }),
      }) });
      expect(eventsOf(first.events, 'permission.gap')).toHaveLength(1);
      for (const generation of [1, 2]) {
        const next = await pass(dir, body, { resumeFrom: runId });
        expect(next.journal?.generation).toBe(generation);
        expect(next.executor.calls).toHaveLength(0);
        expect(eventsOf(next.events, 'permission.gap')).toHaveLength(0);
        const cached = eventsOf(next.events, 'agent.cached');
        expect(cached[0]).toMatchObject({ source: { generation: 0, callId: 'a0' }, originalPermissionGaps: reported });
        expect(cached[1]).not.toHaveProperty('originalPermissionGaps');
        const inspection = await inspectWorkflowRun({ runId, journalDir: dir });
        const gaps = inspection.replayEntries.map(entry => entry.permissionGaps);
        expect(gaps).toHaveLength(2);
        expect(gaps[0]).toMatchObject([expect.objectContaining({
          ...reported[0], code: 'PERMISSION_GAP', origin: 'harness', locale: 'fr',
          localizedMessage: 'Le harnais ne peut pas garantir toutes les permissions demandées.',
        })]);
        expect(gaps[1]).toBeUndefined();
      }
      const changed = await pass(dir, body.replace('read\'', 'changed\''), { resumeFrom: runId });
      expect(changed.executor.prompts).toEqual(['changed']);
      const snapshot = await inspectWorkflowRun({ runId, journalDir: dir });
      expect(snapshot.replayEntries.every(entry => entry.permissionGaps === undefined)).toBe(true);
    });
  });

  it('serves an identical resume from the journal, keeps the run id and adds a generation', async () => {
    await withTempDir(async (dir) => {
      const body = `const plan = await agent('plan', ${RO})\nconst done = await agent('apply ' + plan)\nreturn { done, spent: budget.spent() }`;
      const first = await pass(dir, body, { runId: 'wf_same' });
      expect(first.result).toEqual({ done: 'R:apply R:plan', spent: 10 });
      const second = await pass(dir, body, { resumeFrom: 'wf_same' });
      expect(second.runId).toBe('wf_same');
      expect(second.executor.calls).toHaveLength(0);
      // The script sees the original usage while the new execution spends nothing.
      expect(second.result).toEqual({ done: 'R:apply R:plan', spent: 10 });
      expect(second.usage.output).toBe(0);
      expect(second.agents.map((a) => a.status)).toEqual(['cached', 'cached']);
      expect(second.journal).toMatchObject({ generation: 1, resumed: { fromGeneration: 0, entries: 2 } });
      expect(eventsOf(second.events, 'run.start')[0]?.journal).toMatchObject({ generation: 1 });
      const cached = eventsOf(second.events, 'agent.cached');
      expect(cached.map((e) => e.source)).toEqual([
        { generation: 0, seq: 0, callId: 'a0', slot: 'a0', label: 'plan' },
        { generation: 0, seq: 1, callId: 'a1', slot: 'a1', label: 'apply R:plan' },
      ]);
      expect(cached[0]?.originalUsage).toMatchObject({ output: 5 });
      const all = await lines(dir, 'wf_same');
      expect(all.filter((l) => l['type'] === 'generation').map((l) => l['resumeOf'])).toEqual([undefined, { generation: 0, entries: 2 }]);
      expect(all.filter((l) => l['type'] === 'hit').map((l) => l['rank'])).toEqual([0, 1]);
      // The journal before the resume is kept aside.
      const backup = await readFile(join(dir, 'wf_same', 'journal.jsonl.bak'), 'utf8');
      expect(backup.split('\n').filter((l) => l !== '')).toHaveLength(6);
    });
  });

  it('says why each call runs again: changed, input-changed, new, after-writer', async () => {
    await withTempDir(async (dir) => {
      await pass(dir, `const r = await agent('look', ${RO})\nawait agent('fix ' + r)\nawait agent('write docs')\nawait agent('check', ${RO})`, { runId: 'wf_why' });
      const second = await pass(
        dir,
        `const r = await agent('look harder', ${RO})\nawait agent('fix ' + r)\nawait agent('write docs')\nawait agent('check', ${RO})\nawait agent('extra', ${RO})`,
        { resumeFrom: 'wf_why' },
      );
      const why = reruns(second.events);
      expect(why['look harder']).toMatchObject({ reason: 'changed', changedFields: ['prompt'], previous: { generation: 0, seq: 0, slot: 'a0' } });
      // Only the prompt differs, and the new result of 'look harder' fed it.
      expect(why['fix R:look harder']).toMatchObject({ reason: 'input-changed', changedFields: ['prompt'], previous: { slot: 'a1' } });
      // The new writer at a1 set a barrier at the position of the old fix.
      expect(why['write docs']).toMatchObject({ reason: 'after-writer', barrier: { reason: 'input-changed', slot: 'a1' } });
      expect(why['check']?.reason).toBe('after-writer');
      expect(why['extra']).toEqual({ reason: 'new' });
      expect(cachedLabels(second.events)).toEqual([]);
    });
  });

  it('runs a changed option again and names the fields that differ', async () => {
    await withTempDir(async (dir) => {
      await pass(dir, `await agent('scan', ${RO})\nawait agent('summarize', ${RO})`, { runId: 'wf_opts' });
      const second = await pass(dir, `await agent('scan', ${RO})\nawait agent('summarize', { model: 'haiku', effort: 'low', dw: { permissions: { mode: 'read-only' } } })`, {
        resumeFrom: 'wf_opts',
      });
      expect(cachedLabels(second.events)).toEqual(['scan']);
      expect(reruns(second.events)['summarize']).toMatchObject({ reason: 'changed', changedFields: ['model', 'effort'] });
    });
  });

  it('runs a failed call again, and a call that was declared removed when the script reaches it', async () => {
    await withTempDir(async (dir) => {
      const flaky = echo({ respond: (req) => (req.prompt === 'flaky' ? { status: 'error', error: { message: 'boom' } } : { text: `R:${req.prompt}` }) });
      await pass(dir, `const a = await agent('flaky', ${RO})\nawait agent('first', ${RO})\nawait agent('second', ${RO})\nreturn a`, { runId: 'wf_fail', executor: flaky });
      // 'second' now comes first: it waits for the saved calls that started
      // before it; nothing runs, so 'first' is declared removed (a reader: no
      // barrier) and 'second' is served. 'first' then comes too late.
      const second = await pass(dir, `const a = await agent('flaky', ${RO})\nawait agent('second', ${RO})\nawait agent('first', ${RO})\nreturn a`, {
        resumeFrom: 'wf_fail',
      });
      expect(second.result).toBe('R:flaky');
      const why = reruns(second.events);
      expect(why['flaky']).toMatchObject({ reason: 'failed', previous: { seq: 0 } });
      expect(why['first']).toMatchObject({ reason: 'removed', previous: { seq: 1 } });
      expect(cachedLabels(second.events)).toEqual(['second']);
      const all = await lines(dir, 'wf_fail');
      expect(all.filter((l) => l['type'] === 'removed')).toEqual([{ type: 'removed', rank: 1, key: expect.any(String) }]);
    });
  });

  it('resumes a run stopped with agents in flight: an unfinished writer runs again and sets a barrier, an unfinished reader does not', async () => {
    await withTempDir(async (dir) => {
      const body = `const [seen, fixed] = await parallel([() => agent('slow look', ${RO}), () => agent('quick fix')])
        await agent('slow write')
        await agent('after', ${RO})
        return [seen, fixed]`;
      const controller = new AbortController();
      const slow = echo({ latencyMs: (req) => (req.prompt.startsWith('slow') ? 5_000 : 1) });
      const firstEvents: RunEvent[] = [];
      const first = runWorkflow({
        script: script(body),
        executors: [slow],
        journalDir: dir,
        runId: 'wf_stop',
        signal: controller.signal,
        onEvent: (e) => {
          firstEvents.push(e);
          if (e.type === 'agent.end' && e.call.label === 'quick fix') setTimeout(() => controller.abort(), 5);
        },
      });
      expect(await first.catch((e: unknown) => e)).toMatchObject({ status: 'aborted' });
      let all = await lines(dir, 'wf_stop');
      expect(all.filter((l) => l['type'] === 'started').map((l) => l['label'])).toEqual(['slow look', 'quick fix']);
      expect(all.filter((l) => l['type'] === 'result').map((l) => l['seq'])).toEqual([1]);
      expect(all.at(-1)).toMatchObject({ type: 'end', status: 'aborted' });

      // The reader in flight did not invalidate the writer that finished after it started.
      const second = await pass(dir, body, { resumeFrom: 'wf_stop' });
      expect(second.result).toEqual(['R:slow look', 'R:quick fix']);
      expect(cachedLabels(second.events)).toEqual(['quick fix']);
      expect(reruns(second.events)['slow look']).toMatchObject({ reason: 'unfinished', previous: { seq: 0 } });
      expect(reruns(second.events)['slow write']).toEqual({ reason: 'new' });
      expect(firstEvents.filter((e) => e.type === 'agent.start').map((e) => (e.type === 'agent.start' ? e.call.label : ''))).toEqual([
        'slow look',
        'quick fix',
      ]);
    });
  });

  it('runs an unfinished writer again with a barrier at its original position', async () => {
    await withTempDir(async (dir) => {
      const body = `const [a, b] = await parallel([() => agent('slow write'), () => agent('quick look', ${RO})])\nreturn [a, b]`;
      const controller = new AbortController();
      const first = runWorkflow({
        script: script(body),
        executors: [echo({ latencyMs: (req) => (req.prompt === 'slow write' ? 5_000 : 1) })],
        journalDir: dir,
        runId: 'wf_unf',
        signal: controller.signal,
        onEvent: (e) => {
          if (e.type === 'agent.end') setTimeout(() => controller.abort(), 5);
        },
      });
      await first.catch(() => undefined);
      const second = await pass(dir, body, { resumeFrom: 'wf_unf' });
      expect(second.result).toEqual(['R:slow write', 'R:quick look']);
      const why = reruns(second.events);
      expect(why['slow write']).toMatchObject({ reason: 'unfinished' });
      // 'quick look' started after the writer: its saved result is not reused.
      expect(why['quick look']).toMatchObject({ reason: 'after-writer', barrier: { reason: 'unfinished', label: 'slow write' } });
    });
  });

  it('ignores a truncated last line, keeps a backup and truncates the file before appending', async () => {
    await withTempDir(async (dir) => {
      const body = `const a = await agent('one')\nconst b = await agent('two ' + a)\nreturn b`;
      await pass(dir, body, { runId: 'wf_cut' });
      const file = join(dir, 'wf_cut', 'journal.jsonl');
      const full = await readFile(file, 'utf8');
      // A crash in the middle of writing the last result: no end line, half a result line.
      const kept = full.split('\n').slice(0, 4);
      const torn = `${kept.join('\n')}\n{"type":"result","seq":1,"key":"`;
      await writeFile(file, torn);

      await expect(pass(dir, body, { resumeFrom: 'wf_cut' })).rejects.toMatchObject({ code: 'STOP_UNCONFIRMED' });
      expect(await readFile(file, 'utf8')).toBe(torn);
      const second = await pass(dir, body, { resumeFrom: 'wf_cut', acknowledgeUnconfirmed: true });
      expect(second.result).toBe('R:two R:one');
      expect(cachedLabels(second.events)).toEqual(['one']);
      expect(reruns(second.events)['two R:one']).toMatchObject({ reason: 'unfinished', effectsUncertain: true });
      expect(await readFile(`${file}.bak`, 'utf8')).toBe(torn);
      const after = await readFile(file, 'utf8');
      expect(after.startsWith(`${kept.join('\n')}\n{"type":"generation"`)).toBe(true);
      const state = await readJournal(file, 'wf_cut');
      expect(state.generations.map((g) => g.status)).toEqual([undefined, 'completed']);
      expect(state.validLength).toBe(state.size);
    });
  });

  it('resumes a journal whose header never reached the disk as a fresh run', async () => {
    await withTempDir(async (dir) => {
      await pass(dir, "return await agent('one')", { runId: 'wf_empty' });
      await writeFile(join(dir, 'wf_empty', 'journal.jsonl'), '{"type":"generation","for');
      const second = await pass(dir, "return await agent('one')", { resumeFrom: 'wf_empty' });
      expect(second.journal).toMatchObject({ generation: 0 });
      expect(second.executor.calls).toHaveLength(1);
      const all = await lines(dir, 'wf_empty');
      expect(all[0]).toMatchObject({ type: 'generation', generation: 0 });
    });
  });

  it('replays a loop whose control depends on the results, and follows a new path when they change', async () => {
    await withTempDir(async (dir) => {
      const schema = "{ type: 'object', required: ['next', 'done'], properties: { next: { type: 'string' }, done: { type: 'boolean' } } }";
      const body = (extra: string) => `let state = 'x'
        const steps = []
        for (;;) {
          const r = await agent('step after ' + state${extra}, { schema: ${schema} })
          steps.push(r.next)
          if (r.done) break
          state = r.next
        }
        return steps`;
      // Each step appends a letter; the executor decides when to stop.
      const stepper = (stopAt: number) =>
        new FakeExecutor({
          respond: (req) => {
            const state = /step after (x+)/.exec(req.prompt)?.[1] ?? 'x';
            return { structured: { next: `${state}x`, done: state.length + 1 >= stopAt } };
          },
        });
      const first = await pass(dir, body(''), { runId: 'wf_loop', executor: stepper(6) });
      expect(first.result).toEqual(['xx', 'xxx', 'xxxx', 'xxxxx', 'xxxxxx']);

      // Identical resume: the loop takes the same path from the journal, whatever the executor would say now.
      const same = await pass(dir, body(''), { resumeFrom: 'wf_loop', executor: stepper(3) });
      expect(same.result).toEqual(first.result);
      expect(same.executor.calls).toHaveLength(0);

      // The third step is edited (a writer): it and every later step run again, and the
      // executor now stops earlier, so the loop ends before reaching the saved steps.
      const edited = await pass(dir, body(" + (steps.length === 2 ? ' carefully' : '')"), { resumeFrom: 'wf_loop', executor: stepper(4) });
      expect(edited.result).toEqual(['xx', 'xxx', 'xxxx']);
      expect(cachedLabels(edited.events)).toHaveLength(2);
      expect(Object.values(reruns(edited.events)).map((r) => r?.reason)).toEqual(['changed']);
    });
  });

  it('reuses read-only loop steps after an edited step that returned the same result', async () => {
    await withTempDir(async (dir) => {
      const body = (extra: string) => `let state = 'x'
        for (let i = 0; i < 4; i++) state = await agent('grow ' + state${extra}, ${RO})
        return state`;
      const grower = () => new FakeExecutor({ respond: (req) => ({ text: `${/grow (x+)/.exec(req.prompt)?.[1] ?? ''}x` }) });
      await pass(dir, body(''), { runId: 'wf_rloop', executor: grower() });
      const edited = await pass(dir, body(" + (i === 1 ? ' please' : '')"), { resumeFrom: 'wf_rloop', executor: grower() });
      expect(edited.result).toBe('xxxxx');
      // Only the edited reader ran; the old step 1 was declared removed (a reader: no barrier).
      expect(edited.executor.prompts).toEqual(['grow xx please']);
      expect(cachedLabels(edited.events)).toHaveLength(3);
    });
  });

  it('resumes child workflows from the journal', async () => {
    await withTempDir(async (dir) => {
      await writeFile(join(dir, 'child.js'), script(`return await pipeline(args.items, (x) => agent('check ' + x, ${RO}), (r) => agent('fix ' + r))`));
      const parentPath = join(dir, 'parent.js');
      await writeFile(parentPath, script(`const a = await workflow({ scriptPath: './child.js' }, { items: ['a', 'b'] })\nreturn [a, await agent('report ' + a.join(','))]`));
      const run = (options: Partial<RunWorkflowOptions>) => runWorkflow({ scriptPath: parentPath, executors: [echo()], journalDir: join(dir, 'runs'), ...options });
      const first = await run({ runId: 'wf_child' });
      const executor = echo();
      const second = await run({ resumeFrom: 'wf_child', executors: [executor] });
      expect(second.result).toEqual(first.result);
      expect(executor.calls).toHaveLength(0);
      expect(second.agents.map((a) => a.slot)).toEqual(first.agents.map((a) => a.slot));

      await writeFile(join(dir, 'child.js'), script(`return await pipeline(args.items, (x) => agent('check changed ' + x, ${RO}), (r) => agent('fix ' + r))`));
      const third = await run({ resumeFrom: 'wf_child' });
      expect(third.result).not.toEqual(first.result);
      expect(third.agents.map((agent) => agent.status)).toEqual(['ok', 'ok', 'ok', 'ok', 'ok']);
    });
  });

  it('resumes several times: the second resume replays the first one', async () => {
    await withTempDir(async (dir) => {
      for (const seed of [1, 2, 3, 4, 5]) {
        const runId = `wf_multi${seed}`;
        const run = (edit: 'none' | 'editFixC', resumeFrom?: string, executorSeed = seed) =>
          runWorkflow({
            script: shapeScript('pipeline 2 etapes', edit),
            executors: [simExecutor(executorSeed)],
            journalDir: dir,
            runId,
            ...(resumeFrom === undefined ? {} : { resumeFrom }),
          });
        await run('none');
        const once = await run('editFixC', runId, seed + 1000);
        expect(once.agents.filter((a) => a.status !== 'cached').length).toBeGreaterThan(0);
        const executor = simExecutor(seed + 2000);
        const twice = await runWorkflow({ script: shapeScript('pipeline 2 etapes', 'editFixC'), executors: [executor], journalDir: dir, resumeFrom: runId });
        expect(twice.result).toEqual(once.result);
        expect(executor.calls).toHaveLength(0);
        expect(twice.journal).toMatchObject({ generation: 2, resumed: { fromGeneration: 1, entries: 12 } });
        const state = await readJournal(join(dir, runId, 'journal.jsonl'), runId);
        expect(state.generations.map((g) => [g.generation, g.status, g.reused + g.started])).toEqual([
          [0, 'completed', 12],
          [1, 'completed', 12],
          [2, 'completed', 12],
        ]);
      }
    });
  });

  it('stays safe when a reused result was fed by a rerun that returned the same value (it may run again)', async () => {
    await withTempDir(async (dir) => {
      // The reader's answer does not depend on its prompt.
      const constant = () => new FakeExecutor({ respond: (req) => ({ text: req.prompt.startsWith('look') ? 'same' : `R:${req.prompt}` }) });
      await pass(dir, `const r = await agent('look', ${RO})\nreturn await agent('fix ' + r)`, { runId: 'wf_feed', executor: constant() });
      const once = await pass(dir, `const r = await agent('look v2', ${RO})\nreturn await agent('fix ' + r)`, { resumeFrom: 'wf_feed', executor: constant() });
      expect(cachedLabels(once.events)).toEqual(['fix same']);
      // In the journal, the reused 'fix same' ran (generation 0) before 'look v2' (generation 1),
      // but the script needs 'look v2' first: D15 cannot serve both in order and falls back to running them.
      const twice = await pass(dir, `const r = await agent('look v2', ${RO})\nreturn await agent('fix ' + r)`, { resumeFrom: 'wf_feed', executor: constant() });
      expect(twice.result).toBe('R:fix same');
      expect(Object.keys(reruns(twice.events)).sort()).toEqual(['fix same', 'look v2']);
    });
  });
});

describe('the simulation shapes through the public API (resumeFrom, fsync on)', () => {
  it('an identical resume of every shape runs nothing', async () => {
    await withTempDir(async (dir) => {
      for (const shape of Object.keys(SHAPES) as (keyof typeof SHAPES)[]) {
        const runId = `wf_${Object.keys(SHAPES).indexOf(shape)}`;
        const first = await runWorkflow({ script: shapeScript(shape), executors: [simExecutor(7)], journalDir: dir, runId });
        const executor = simExecutor(1007);
        const second = await runWorkflow({ script: shapeScript(shape), executors: [executor], journalDir: dir, resumeFrom: runId });
        expect(second.result, shape).toEqual(first.result);
        expect(executor.calls, shape).toHaveLength(0);
      }
    });
  });
});
