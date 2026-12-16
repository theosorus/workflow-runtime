import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { main, type CliIo } from '../src/cli.js';
import { script, withTempDir } from './helpers.js';

async function cli(args: string[], terminal?: CliIo['terminal']) {
  let stdout = '';
  let stderr = '';
  const code = await main(args, {
    stdout: (text) => { stdout += text; },
    stderr: (text) => { stderr += text; },
    ...(terminal ? { terminal } : {}),
  });
  return { code, stdout, stderr };
}

describe('dw interface terminal', () => {
  it('opens the menu only when offered, and executes a self-contained simulation', async () => {
    const demo = await cli([], { color: false, choose: async () => ['demo'] });
    expect(demo.code).toBe(0);
    expect(demo.stderr).toContain('Simulation locale');
    expect(demo.stderr).toContain('Documentation');
    expect(demo.stdout).toContain('Résultat');
    expect(demo.stdout).not.toContain('Journal');
    expect(await cli([], { color: false, choose: async () => undefined })).toEqual({ code: 0, stdout: '', stderr: '' });
  });

  it('creates and checks a starter, and preserves an existing file', async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, 'starter.js');
      const created = await cli(['init', path, '--format', 'human']);
      expect(created).toMatchObject({ code: 0, stdout: expect.stringContaining('Workflow créé') });
      const checked = await cli(['check', path]);
      expect(JSON.parse(checked.stdout).meta).toMatchObject({ name: 'checklist-projet' });
      const duplicate = await cli(['init', path, '--json']);
      expect(duplicate).toMatchObject({ code: 1, stdout: expect.stringContaining('EEXIST') });
    });
  });

  it('shows human progress, reopens a recent run and resumes with cached agents', async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, 'starter.js');
      const journalDir = join(dir, 'mes runs');
      await writeFile(path, script("phase('Lecture'); return await agent('salut', { label: 'Un agent' })"));
      const options = ['--journal-dir', journalDir, '--cwd', dir];
      const first = await cli(['run', path, ...options], { color: true });
      expect(first.code).toBe(0);
      expect(first.stderr).toContain('Lecture');
      expect(first.stderr).toContain('Un agent');
      expect(first.stdout).toContain('fake: Un agent');
      expect(first.stdout).toContain('\u001b[');
      expect(first.stdout).toContain(`--journal-dir '${journalDir}'`);

      const history = await cli(['runs', '--journal-dir', journalDir, '--json']);
      const [entry] = JSON.parse(history.stdout).runs as { runId: string; status: string }[];
      expect(entry?.status).toBe('completed');
      const runId = entry!.runId;
      const inspection = await cli(['inspect', runId, '--journal-dir', journalDir, '--format', 'human', '--results']);
      expect(inspection.stdout).toContain('Appels conservés');
      expect(inspection.stdout).toContain('fake: Un agent');

      const resumed = await cli(['resume', runId, path, ...options, '--format', 'ndjson']);
      expect(resumed.code).toBe(0);
      const events = resumed.stdout.trim().split('\n').map((line) => JSON.parse(line));
      expect(events.some((event) => event.type === 'agent.cached')).toBe(true);
      expect(events.at(-1)).toMatchObject({ type: 'run.result', runId, usage: { output: 0 }, result: 'fake: Un agent' });
    });
  });

  it('keeps plain human output readable and makes partial failures visible', async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, 'partial.js');
      await writeFile(path, script(`log(${JSON.stringify('\u001b[31mjournal\u001b[0m')});
        const failed = await parallel([() => { throw new Error('branche indisponible') }]);
        return { failed };`));
      const run = await cli(['run', path, '--no-color', '--no-journal'], { color: true, columns: () => 80 });
      expect(run.code).toBe(0);
      expect(run.stdout).toContain('Terminé avec erreurs');
      expect(run.stdout).toContain('branche indisponible');
      expect(run.stderr).toContain('journal');
      expect(run.stdout + run.stderr).not.toContain('\u001b');
    });
  });

  it('does not render terminal controls from malformed journal directory names', async () => {
    await withTempDir(async (dir) => {
      const broken = join(dir, '\u001b[31mrun');
      await mkdir(broken);
      await writeFile(join(broken, 'journal.jsonl'), 'invalid\n');
      const history = await cli(['runs', '--journal-dir', dir, '--format', 'human']);
      expect(history.stdout).toContain('Journal illisible');
      expect(history.stdout).not.toContain('\u001b');
    });
  });

  it('keeps JSON clean in a terminal and rejects ambiguous format or model options', async () => {
    const json = await cli(['demo', '--json'], { color: true });
    expect(JSON.parse(json.stdout).agents).toHaveLength(2);
    expect(json.stderr).not.toContain('\u001b');
    expect((await cli(['demo', '--events', '--json'])).code).toBe(2);
    expect((await cli(['inspect', 'wf_unknown', '--events'])).code).toBe(2);
    const model = await cli(['run', 'unused.js', '--executor', 'fake', '--model', 'unknown']);
    expect(JSON.parse(model.stdout).error).toMatchObject({ code: 'INVALID_ARGS' });
    const journal = await cli(['run', 'unused.js', '--no-journal', '--journal-dir', '.dw/runs']);
    expect(journal.code).toBe(2);
  });
});
