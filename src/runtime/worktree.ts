import { execFile } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { WorkflowError } from '../errors.js';
import { Semaphore } from './semaphore.js';

export interface Worktree {
  /** Directory handed to the agent as its cwd (the run cwd, mapped into the worktree). */
  cwd: string;
  /** Root of the worktree. */
  path: string;
  /** Temporary directory that contains the worktree. */
  base: string;
  /** Top level of the repository the worktree belongs to. */
  repo: string;
  /** Commit the worktree started from. */
  head: string;
}

/**
 * isolation: 'worktree'. A fresh detached git worktree in a temporary
 * directory per agent; creation and removal are serialized (git locks its
 * worktree metadata). A worktree is removed only if it stayed clean: no
 * modified, untracked or ignored file, and no new commit.
 */
export class WorktreeManager {
  private readonly lock = new Semaphore(1);

  constructor(private revision?: string) {}

  async create(cwd: string, signal?: AbortSignal): Promise<Worktree> {
    return this.lock.run(async () => {
      signal?.throwIfAborted();
      let repo: string;
      let inside: string;
      let head: string;
      try {
        repo = await git(cwd, ['rev-parse', '--show-toplevel'], signal);
        inside = relative(await realpath(repo), await realpath(cwd));
        head = this.revision ??= await git(repo, ['rev-parse', '--verify', 'HEAD'], signal);
      } catch (error) {
        throw new WorkflowError('WORKTREE', `isolation: 'worktree' needs a git repository, and ${cwd} is not in one`, { cause: error });
      }
      const base = await mkdtemp(join(tmpdir(), 'dw-worktree-'));
      const path = join(base, 'wt');
      try {
        await git(repo, ['worktree', 'add', '--detach', path, head], signal);
        return { cwd: inside === '' ? path : join(path, inside), path, base, repo, head };
      } catch (error) {
        await git(repo, ['worktree', 'remove', '--force', path]).catch(() => undefined);
        await rm(base, { recursive: true, force: true });
        throw new WorkflowError('WORKTREE', `could not create a git worktree: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }
    });
  }

  /** Removes the worktree if it stayed clean. Returns whether it was kept. */
  async release(worktree: Worktree): Promise<{ kept: boolean }> {
    return this.lock.run(async () => {
      try {
        const status = await git(worktree.path, ['status', '--porcelain', '--untracked-files=all', '--ignored=matching']);
        const head = await git(worktree.path, ['rev-parse', 'HEAD']);
        if (status !== '' || head !== worktree.head) return { kept: true };
        await git(worktree.repo, ['worktree', 'remove', '--force', worktree.path]);
        await rm(worktree.base, { recursive: true, force: true });
        return { kept: false };
      } catch {
        // If git cannot tell, keep the files: losing work is worse than a stray directory.
        return { kept: true };
      }
    });
  }
}

/** An optional clean revision identity. Plain folders and unborn repos have no commit. */
export function gitHead(cwd: string): Promise<string | undefined> {
  return git(cwd, ['rev-parse', '--verify', 'HEAD']).catch(() => undefined);
}

function git(cwd: string, args: string[], signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, encoding: 'utf8', timeout: 15_000, ...(signal === undefined ? {} : { signal }) }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(`git ${args.join(' ')}: ${stderr.trim() || error.message}`));
        return;
      }
      resolve(stdout.trim());
    });
  });
}
