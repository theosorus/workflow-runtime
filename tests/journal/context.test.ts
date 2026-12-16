import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { FakeExecutor } from '../../src/executor/fake.js';
import { inspectWorkflowRun } from '../../src/journal/inspect.js';
import { runWorkflow } from '../../src/run.js';
import { script, withTempDir } from '../helpers.js';

const exec = promisify(execFile);
const reader = script("return agent('read', { dw: { permissions: { mode: 'read-only' } } })");

describe('replay context', () => {
  it('never serves the result for a different working directory', async () => {
    await withTempDir(async (dir) => {
      const firstDir = join(dir, 'a');
      const secondDir = join(dir, 'b');
      await mkdir(firstDir);
      await mkdir(secondDir);
      await writeFile(join(firstDir, 'value.txt'), 'first');
      await writeFile(join(secondDir, 'value.txt'), 'second');
      const executor = new FakeExecutor({ respond: async ({ cwd }) => ({ text: await readFile(join(cwd, 'value.txt'), 'utf8') }) });
      const options = { script: reader, executors: [executor], journalDir: join(dir, 'runs') };
      const first = await runWorkflow({ ...options, cwd: firstDir });
      const second = await runWorkflow({ ...options, cwd: secondDir, resumeFrom: first.runId });
      expect([first.result, second.result]).toEqual(['first', 'second']);
      expect(second.journal?.resumed?.discarded).toMatchObject({ reason: 'context-changed', entries: 1 });
      const third = await runWorkflow({ ...options, cwd: secondDir, resumeFrom: first.runId });
      expect(third.result).toBe('second');
      expect(third.agents[0]?.status).toBe('cached');
      expect(executor.calls).toHaveLength(2);
    });
  });

  it('binds a worktree to its recorded Git revision', async () => {
    await withTempDir(async (dir) => {
      const cwd = join(dir, 'repo');
      await mkdir(cwd);
      const git = (...args: string[]) => exec('git', args, { cwd });
      await git('init', '-q');
      await git('config', 'user.name', 'Test');
      await git('config', 'user.email', 'test@example.invalid');
      const commit = async (value: string) => {
        await writeFile(join(cwd, 'value.txt'), value);
        await git('add', 'value.txt');
        await git('commit', '-qm', value);
      };
      await commit('original');
      const executor = new FakeExecutor({
        respond: async (request) => ({ text: await readFile(join(request.cwd, 'value.txt'), 'utf8'), session: 'test-session' }),
      });
      const options = {
        cwd, executors: [executor], journalDir: join(dir, 'runs'),
        script: script("return agent('read', { isolation: 'worktree', dw: { permissions: { mode: 'read-only' } } })"),
      };
      const first = await runWorkflow(options);
      await commit('updated');
      const second = await runWorkflow({ ...options, resumeFrom: first.runId });
      expect([first.result, second.result]).toEqual(['original', 'updated']);
      expect(second.agents[0]?.status).toBe('ok');
      expect(second.agents[0]?.worktree?.kept).toBe(false);
      const snapshot = await inspectWorkflowRun({ runId: first.runId, journalDir: options.journalDir });
      expect(snapshot.replayEntries[0]).toMatchObject({
        worktreePath: second.agents[0]?.worktree?.path,
        harnessSession: 'test-session',
      });
    });
  });

  it('compares a resume with the revision the previous run left, so commits made by its own agents keep the cache', async () => {
    await withTempDir(async (dir) => {
      const cwd = join(dir, 'repo');
      await mkdir(cwd);
      const git = (...args: string[]) => exec('git', args, { cwd });
      await git('init', '-q');
      await git('config', 'user.name', 'Test');
      await git('config', 'user.email', 'test@example.invalid');
      await git('config', 'commit.gpgsign', 'false');
      const commit = async (file: string, value: string) => {
        await writeFile(join(cwd, file), value);
        await git('add', file);
        await git('commit', '-qm', value);
      };
      await commit('value.txt', 'original');
      // The writer commits, as coding agents often do: HEAD moves during the run.
      const executor = new FakeExecutor({
        respond: async (request) => {
          if (request.prompt === 'fix and commit') await commit('fix.txt', `fix ${executor.calls.length}`);
          return { text: await readFile(join(cwd, 'value.txt'), 'utf8') };
        },
      });
      const options = {
        cwd, executors: [executor], journalDir: join(dir, 'runs'),
        script: script("const seen = await agent('read', { dw: { permissions: { mode: 'read-only' } } })\nreturn [seen, await agent('fix and commit')]"),
      };
      const first = await runWorkflow(options);
      const resumed = await runWorkflow({ ...options, resumeFrom: first.runId });
      expect(resumed.journal?.resumed?.discarded).toBeUndefined();
      expect(resumed.agents.map((agent) => agent.status)).toEqual(['cached', 'cached']);
      expect(executor.calls).toHaveLength(2);

      // A change made after the run still discards the cache.
      await commit('value.txt', 'edited by hand');
      const edited = await runWorkflow({ ...options, resumeFrom: first.runId });
      expect(edited.journal?.resumed?.discarded).toMatchObject({ reason: 'context-changed', entries: 2 });
      expect(edited.result).toEqual(['edited by hand', 'edited by hand']);
    });
  });

  it('invalidates an explicit change of input or harness profile version', async () => {
    await withTempDir(async (journalDir) => {
      const executor = new FakeExecutor();
      const options = { script: reader, executors: [executor], cwd: journalDir, journalDir };
      const first = await runWorkflow({ ...options, resumeContext: 'v1' });
      const resumed = await runWorkflow({ ...options, resumeFrom: first.runId, resumeContext: 'v2' });
      expect(resumed.agents[0]?.status).toBe('ok');
      expect(executor.calls).toHaveLength(2);
    });
  });
});
