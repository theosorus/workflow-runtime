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
