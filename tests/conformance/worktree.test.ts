import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { FakeExecutor } from '../../src/executor/fake.js';
import { eventsOf, run, withTempDir } from '../helpers.js';

const exec = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec('git', args, { cwd });
  return stdout.trim();
}

async function makeRepo(dir: string): Promise<string> {
  const repo = join(dir, 'repo');
  await mkdir(join(repo, 'src'), { recursive: true });
  await git(repo, 'init', '-q');
  await writeFile(join(repo, 'src', 'a.txt'), 'a\n');
  await git(repo, 'add', '.');
  await git(repo, '-c', 'user.email=test@example.com', '-c', 'user.name=test', 'commit', '-q', '-m', 'init');
  return repo;
}

describe("isolation: 'worktree'", () => {
  it('runs the agent in a fresh worktree and removes it when it stayed clean', async () => {
    await withTempDir(async (dir) => {
      const repo = await makeRepo(dir);
      const executor = new FakeExecutor();
      const result = await run("return await agent('look', { isolation: 'worktree' })", { executor, cwd: join(repo, 'src') });
      const cwd = executor.calls[0]?.request.cwd ?? '';
      expect(cwd).not.toContain(repo);
      expect(cwd.endsWith(join('wt', 'src'))).toBe(true);
      const [end] = eventsOf(result.events, 'agent.end');
      expect(end?.worktree?.kept).toBe(false);
      expect(existsSync(cwd)).toBe(false);
      expect((await git(repo, 'worktree', 'list')).split('\n')).toHaveLength(1);
    });
  });

  it('keeps a worktree the agent modified', async () => {
    await withTempDir(async (dir) => {
      const repo = await makeRepo(dir);
      const executor = new FakeExecutor({
        respond: async (req) => {
          await writeFile(join(req.cwd, 'new.txt'), 'x');
          return { text: 'edited' };
        },
      });
      const result = await run("return await agent('edit', { isolation: 'worktree' })", { executor, cwd: repo });
      const worktree = result.agents[0]?.worktree;
      expect(worktree?.kept).toBe(true);
      expect(existsSync(join(worktree?.path ?? '', 'new.txt'))).toBe(true);
      await git(repo, 'worktree', 'remove', '--force', worktree?.path ?? '');
      await rm(join(worktree?.path ?? '', '..'), { recursive: true, force: true });
    });
  });

  it('creates worktrees one at a time when agents run in parallel', async () => {
    await withTempDir(async (dir) => {
      const repo = await makeRepo(dir);
      const executor = new FakeExecutor({ latencyMs: 5 });
      const result = await run("return await parallel([1, 2, 3, 4].map((i) => () => agent('w' + i, { isolation: 'worktree' })))", { executor, cwd: repo });
      expect(result.result).toEqual(['fake: w1', 'fake: w2', 'fake: w3', 'fake: w4']);
      expect(new Set(executor.calls.map((c) => c.request.cwd)).size).toBe(4);
      expect((await git(repo, 'worktree', 'list')).split('\n')).toHaveLength(1);
    });
  });

  it('preserves files an agent generated even if Git ignores them', async () => {
    await withTempDir(async (dir) => {
      const repo = await makeRepo(dir);
      await writeFile(join(repo, '.gitignore'), 'output.txt\n');
      await git(repo, 'add', '.gitignore');
      await git(repo, 'commit', '-m', 'Ignore generated output');
      const executor = new FakeExecutor({
        respond: async ({ cwd }) => { await writeFile(join(cwd, 'output.txt'), 'result'); },
      });
      const result = await run("return await agent('generate', { isolation: 'worktree' })", { executor, cwd: repo });
      const worktree = result.agents[0]?.worktree;
      if (!worktree) throw new Error('missing worktree');
      try {
        expect(worktree.kept).toBe(true);
        expect(existsSync(join(worktree.path, 'output.txt'))).toBe(true);
      } finally {
        if (worktree.kept) {
          await git(repo, 'worktree', 'remove', '--force', worktree.path);
          await rm(join(worktree.path, '..'), { recursive: true, force: true });
        }
      }
    });
  });

  it('throws when the run directory is not in a git repository', async () => {
    await withTempDir(async (dir) => {
      const result = await run("try { await agent('x', { isolation: 'worktree' }) } catch (e) { return e.code }", { cwd: dir });
      expect(result.result).toBe('WORKTREE');
      expect(result.executor.calls).toHaveLength(0);
    });
  });
});
