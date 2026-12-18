import { mkdir, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { listWorkflowRuns } from '../src/cli/history.js';
import { JOURNAL_FILE, JOURNAL_FORMAT } from '../src/journal/format.js';
import { withTempDir } from './helpers.js';

function header(runId: string, generation = 0, workflow = 'example') {
  return { type: 'generation', format: JOURNAL_FORMAT, runId, generation, workflow, scriptHash: 'hash' };
}

const completed = { type: 'end', status: 'completed', racyScopes: [] };
const started = {
  type: 'started',
  seq: 0,
  callId: 'a0',
  key: 'call',
  path: '',
  slot: 'a0',
  contentHash: 'hash',
  occurrence: 0,
  canWrite: true,
  label: 'example',
  content: { prompt: 'read', executor: 'fake', protocolVersion: '1', permissions: { mode: 'write' } },
};
const result = {
  type: 'result', seq: 0, key: 'call', status: 'ok', value: 'example', attempts: 1,
  usage: { input: 0, output: 1, cacheRead: 0, cacheWrite: 0 },
};

function jsonl(...records: object[]): string {
  return records.map((record) => `${JSON.stringify(record)}\n`).join('');
}

async function writeJournal(dir: string, runId: string, content: string, updatedAt: Date) {
  const runDir = join(dir, runId);
  await mkdir(runDir);
  const path = join(runDir, JOURNAL_FILE);
  await writeFile(path, content);
  await utimes(path, updatedAt, updatedAt);
  return path;
}

describe('listWorkflowRuns', () => {
  it('returns an empty history for an absent directory or unrelated files', async () => {
    await withTempDir(async (dir) => {
      expect(await listWorkflowRuns(join(dir, 'missing'), 5)).toEqual([]);
      await mkdir(join(dir, 'some-folder'));
      await writeFile(join(dir, 'notes.txt'), 'no runs');
      expect(await listWorkflowRuns(dir, 5)).toEqual([]);
    });
  });

  it('keeps the latest journals across batches with deterministic ties and the latest generation counts', async () => {
    await withTempDir(async (dir) => {
      const older = new Date('2026-03-10T12:00:00Z');
      const newer = new Date('2026-03-10T13:00:00Z');
      await Promise.all(Array.from({ length: 65 }, (_, index) => {
        const runId = `old-${index}`;
        return writeJournal(dir, runId, jsonl(header(runId), completed), older);
      }));
      await writeJournal(dir, 'recent-z', jsonl(header('recent-z'), completed), newer);
      const path = await writeJournal(dir, 'recent-a', jsonl(
        header('recent-a'), started, result, completed,
        { ...header('recent-a', 1, 'edited'), resumeOf: { generation: 0, entries: 1 } },
        { type: 'hit', rank: 0, key: 'call', callId: 'a0' },
        { ...completed, status: 'failed' },
      ), newer);

      const entries = await listWorkflowRuns(dir, 2);
      expect(entries.map(({ runId }) => runId)).toEqual(['recent-a', 'recent-z']);
      expect(entries[0]).toEqual({
        runId: 'recent-a', path, updatedAt: newer.getTime(), workflow: 'edited', generation: 1,
        status: 'failed', started: 0, reused: 1, unfinishedWriters: 0, incompleteTail: false,
        executors: ['fake'], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      });
    });
  });

  it('gives the cause, the duration, the cost and the harnesses of the latest generation', async () => {
    await withTempDir(async (dir) => {
      const error = { code: 'INVALID_OPTION', message: 'option refusée', line: 12 };
      const other = { ...started, seq: 1, callId: 'a1', key: 'other', slot: 'a1',
        content: { ...started.content, executor: 'fake', requestedExecutor: 'codex' } };
      await writeJournal(dir, 'failed', jsonl(header('failed'), started, result, other, { ...result, seq: 1, key: 'other' }, {
        ...completed, status: 'failed', error, durationMs: 1234,
      }), new Date('2026-03-10T12:00:00Z'));
      expect(await listWorkflowRuns(dir, 1)).toEqual([expect.objectContaining({
        runId: 'failed', status: 'failed', failure: error, durationMs: 1234, executors: ['fake', 'codex'],
        usage: { input: 0, output: 2, cacheRead: 0, cacheWrite: 0 },
      })]);
    });
  });

  it('reports a corrupt journal alongside valid entries', async () => {
    await withTempDir(async (dir) => {
      const now = new Date('2026-03-10T12:00:00Z');
      await writeJournal(dir, 'corrupt', jsonl(header('corrupt'), { type: 'unknown' }), now);
      await writeJournal(dir, 'good', jsonl(header('good'), completed), now);

      const entries = await listWorkflowRuns(dir, 2);
      expect(entries).toEqual([
        expect.objectContaining({ runId: 'corrupt', status: 'corrupt', error: expect.stringContaining('unknown line type') }),
        expect.objectContaining({ runId: 'good', status: 'completed' }),
      ]);
    });
  });

  it('distinguishes a missing end, an incomplete tail and a recorded unconfirmed stop', async () => {
    await withTempDir(async (dir) => {
      const now = new Date('2026-03-10T12:00:00Z');
      await writeJournal(dir, 'empty', '', now);
      await writeJournal(dir, 'partial', jsonl(header('partial'), started) + '{"type":', now);
      await writeJournal(dir, 'uncertain', jsonl(header('uncertain'), started, {
        ...completed, status: 'aborted', unconfirmed: true,
      }), now);

      const entries = await listWorkflowRuns(dir, 3);
      expect(entries).toEqual([
        expect.objectContaining({ runId: 'empty', status: 'incomplete', started: 0, incompleteTail: false }),
        expect.objectContaining({ runId: 'partial', status: 'incomplete', generation: 0, unfinishedWriters: 1, incompleteTail: true }),
        expect.objectContaining({ runId: 'uncertain', status: 'unconfirmed', generation: 0, unfinishedWriters: 1, incompleteTail: false }),
      ]);
    });
  });
});
