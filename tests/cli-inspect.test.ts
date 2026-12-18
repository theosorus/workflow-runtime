import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';
import { script, withTempDir } from './helpers.js';

async function command(argv: string[]) {
  let stdout = '';
  const code = await main(argv, { stdout: (line) => { stdout += line; }, stderr: () => {} });
  return { code, value: JSON.parse(stdout) as unknown };
}

describe('dw inspect', () => {
  it('explains a failed run from its journal alone, with the script line', async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, 'sample.js');
      await writeFile(file, script("await agent('hello')\nconst options = { dw: { harnais: 'codex' } }\nreturn agent('second', options)"));
      const failed = await command(['run', file, '--simulate', '--journal-dir', dir]);
      expect(failed.code).toBe(1);
      const { runId } = failed.value as { runId: string };
      const failure = { code: 'INVALID_OPTION', message: expect.stringContaining('unknown option dw.harnais') };
      const snapshot = await command(['inspect', runId, '--journal-dir', dir]);
      expect(snapshot.value).toMatchObject({ generations: [{ status: 'failed', failure, durationMs: expect.any(Number) }] });
      const history = await command(['runs', '--journal-dir', dir]);
      expect(history.value).toMatchObject({ runs: [{ runId, status: 'failed', failure, simulated: true, executors: ['fake'] }] });

      await writeFile(file, script("await agent('hello')\nthrow new TypeError('prévu')"));
      const thrown = await command(['run', file, '--simulate', '--journal-dir', dir]);
      const last = await command(['inspect', (thrown.value as { runId: string }).runId, '--journal-dir', dir]);
      expect(last.value).toMatchObject({ generations: [{ failure: { code: 'SCRIPT_ERROR', message: 'TypeError · prévu', line: 3 } }] });
    });
  });

  it('reopens durable generations and includes result contents only on request', async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, 'sample.js');
      await writeFile(file, script("return agent('hello', { label: 'greeting' })"));
      const args = ['run', file, '--executor', 'fake', '--journal-dir', dir];
      const first = await command(args);
      expect(first.code).toBe(0);
      const { runId, executionId } = first.value as { runId: string; executionId: string };
      const resumed = await command([...args, '--resume', runId]);
      expect(resumed.code).toBe(0);
      const snapshot = await command(['inspect', runId, '--journal-dir', dir]);
      expect(snapshot).toMatchObject({
        code: 0,
        value: {
          runId, version: 1, incompleteTail: false,
          generations: [
            { executionId, generation: 0, status: 'completed', started: 1, reused: 0 },
            { executionId: (resumed.value as { executionId: string }).executionId, generation: 1, status: 'completed', started: 0, reused: 1 },
          ],
          replayEntries: [{ status: 'ok', label: 'greeting' }],
        },
      });
      expect((snapshot.value as { replayEntries: object[] }).replayEntries[0]).not.toHaveProperty('value');
      const withResults = await command(['inspect', runId, '--journal-dir', dir, '--results']);
      expect(withResults.value).toMatchObject({ replayEntries: [{ value: 'fake: greeting' }] });
    });
  });
});
