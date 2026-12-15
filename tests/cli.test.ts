import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';
import { META, script, withTempDir } from './helpers.js';

async function cli(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const code = await main(argv, { stdout: (t) => (stdout += t), stderr: (t) => (stderr += t) });
  return { code, stdout, stderr };
}

describe('dw run', () => {
  it('runs a script on the fake executor and prints the run as JSON', async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, 'wf.js');
      await writeFile(
        file,
        script("const found = await agent('list', { schema: { type: 'object', required: ['files'], properties: { files: { type: 'array' } } } })\nreturn { found, args, text: await agent('hi') }"),
      );
      const { code, stdout, stderr } = await cli(['run', file, '--args', '{"x":1}']);
      expect(code).toBe(0);
      expect(stderr).toContain('fake executor');
      const output = JSON.parse(stdout) as { runId: string; result: unknown; agents: unknown[] };
      expect(output.result).toEqual({ found: { files: [] }, args: { x: 1 }, text: 'fake: hi' });
      expect(output.runId).toMatch(/^wf_[0-9a-f]{12}$/);
      expect(output.agents).toHaveLength(2);
    });
  });

  it('reads --args from a file with @', async () => {
    await withTempDir(async (dir) => {
      await writeFile(join(dir, 'wf.js'), script('return args'));
      await writeFile(join(dir, 'args.json'), '{"list":[1,2]}');
      const { code, stdout } = await cli(['run', join(dir, 'wf.js'), '--args', `@${join(dir, 'args.json')}`]);
      expect(code).toBe(0);
      expect(JSON.parse(stdout).result).toEqual({ list: [1, 2] });
    });
  });

  it('prints the issues of a rejected script and exits with 1', async () => {
    await withTempDir(async (dir) => {
      await writeFile(join(dir, 'bad.js'), `${META}\nconst t = Date.now()`);
      const { code, stdout } = await cli(['run', join(dir, 'bad.js')]);
      expect(code).toBe(1);
      expect(JSON.parse(stdout).error).toMatchObject({ code: 'NONDETERMINISTIC', issues: [{ code: 'NONDETERMINISTIC', line: 2 }] });
    });
  });

  it('prints a failed run with its logs and exits with 1', async () => {
    await withTempDir(async (dir) => {
      await writeFile(join(dir, 'fail.js'), script("log('step')\nthrow new Error('nope')"));
      const { code, stdout } = await cli(['run', join(dir, 'fail.js')]);
      expect(code).toBe(1);
      expect(JSON.parse(stdout)).toMatchObject({ status: 'failed', error: { code: 'SCRIPT_ERROR' }, logs: ['step'] });
    });
  });

  it('rejects invalid --args JSON', async () => {
    const { code, stdout } = await cli(['run', 'wf.js', '--args', '{nope']);
    expect(code).toBe(1);
    expect(JSON.parse(stdout).error.code).toBe('INVALID_ARGS');
  });

  it('persists the run with --journal-dir and resumes it with --resume', async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, 'wf.js');
      await writeFile(file, script("const a = await agent('one')\nreturn [a, await agent('two ' + a)]"));
      const journalDir = join(dir, 'runs');
      const first = await cli(['run', file, '--journal-dir', journalDir]);
      expect(first.code).toBe(0);
      const run = JSON.parse(first.stdout) as { runId: string; journal: { path: string; generation: number } };
      expect(run.journal).toEqual({ path: join(journalDir, run.runId, 'journal.jsonl'), generation: 0 });

      const second = await cli(['run', file, '--journal-dir', journalDir, '--resume', run.runId]);
      expect(second.code).toBe(0);
      const resumed = JSON.parse(second.stdout) as { runId: string; result: unknown; agents: { status: string }[]; journal: unknown };
      expect(resumed.runId).toBe(run.runId);
      expect(resumed.result).toEqual(['fake: one', 'fake: two fake: one']);
      expect(resumed.agents.map((a) => a.status)).toEqual(['cached', 'cached']);
      expect(resumed.journal).toMatchObject({ generation: 1, resumed: { fromGeneration: 0, entries: 2 } });

      const missing = await cli(['run', file, '--journal-dir', journalDir, '--resume', 'wf_unknown']);
      expect(missing.code).toBe(1);
      expect(JSON.parse(missing.stdout).error.code).toBe('JOURNAL_NOT_FOUND');
    });
  });

  it('chooses executors with --executor and applies --permissions (D5)', async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, 'wf.js');
      await writeFile(file, script("return await agent('hi')"));
      const ok = await cli(['run', file, '--executor', 'fake', '--permissions', '{"executors":{"fake":{"enabled":true,"models":"*"}}}']);
      expect(ok.code).toBe(0);
      expect(ok.stderr).toBe('');
      expect(JSON.parse(ok.stdout).result).toBe('fake: hi');

      const refused = await cli(['run', file, '--executor', 'fake', '--permissions', '{"executors":{"fake":{"enabled":false,"models":"*"}}}']);
      expect(refused.code).toBe(1);
      // The refusal is thrown inside the script, which does not catch it.
      expect(JSON.parse(refused.stdout).error.message).toContain('executor "fake" is not enabled');

      const badConfig = await cli(['run', file, '--permissions', '{"executors":[]}']);
      expect(badConfig.code).toBe(1);
      expect(JSON.parse(badConfig.stdout).error.code).toBe('INVALID_ARGS');

      const unknown = await cli(['run', file, '--executor', 'codex']);
      expect(unknown.code).toBe(2);
      expect(unknown.stderr).toContain('unknown executor codex');
    });
  });

  it('prints usage on a wrong command line', async () => {
    expect((await cli([])).code).toBe(2);
    expect((await cli(['build', 'x.js'])).code).toBe(2);
    expect((await cli(['run', 'x.js', '--nope'])).code).toBe(2);
    expect((await cli(['run', 'x.js', '--resume', 'wf_x'])).code).toBe(2);
    const help = await cli(['--help']);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain('dw run <script>');
  });
});
