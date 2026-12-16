import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli.js';
import { FakeExecutor } from '../src/executor/fake.js';
import { runWorkflow } from '../src/run.js';
import { script, withTempDir } from './helpers.js';

async function cli(argv: string[], profile?: Parameters<typeof main>[3]) {
  let stdout = '';
  let stderr = '';
  const code = await main(argv, {
    stdout: (text) => { stdout += text; },
    stderr: (text) => { stderr += text; },
  }, undefined, profile);
  return { code, stdout, stderr };
}

function records(stdout: string): Record<string, unknown>[] {
  return stdout.trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
}

const workflow = script(`
  phase('Préparation');
  return await parallel([
    () => agent('Explore', { label: 'Recherche', model: 'claude-sonnet-x', isolation: 'worktree',
      dw: { executor: 'claude-code', permissions: { mode: 'write', tools: { allow: ['Bash'] } }, skills: ['private-skill'], mcpServers: ['private-mcp'] } }),
    () => agent('Check', { label: 'Contrôle', model: 'codex-x', dw: { executor: 'codex' },
      schema: { type: 'object', required: ['files'], properties: { files: { type: 'array' } } } }),
    () => agent('Summarize', { label: 'Synthèse', model: 'opencode/model-x', dw: { executor: 'opencode' } }),
  ]);
`);

describe('dw --simulate', () => {
  it('follows mixed-harness steps and never applies profiles, tools or worktrees', async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, 'mixed.js');
      await writeFile(file, workflow);
      const profile = vi.fn((needed: boolean) => needed ? 'not a valid profile' : undefined);
      const { code, stdout, stderr } = await cli(['run', file, '--simulate', '--cwd', dir, '--events', '--fail-on-agent-error'], profile);
      expect(code).toBe(0);
      expect(stderr).toBe('');
      expect(profile).toHaveBeenCalledExactlyOnceWith(false);
      const events = records(stdout);
      expect(events[0]).toMatchObject({ type: 'run.start', simulated: true, defaultExecutor: 'fake' });
      const agents = events.filter((event) => event.type === 'agent.start');
      const descriptions = [
        { label: 'Recherche', executor: 'fake', requestedExecutor: 'claude-code', model: 'claude-sonnet-x', path: 'par0[0]', phase: 'Préparation' },
        { label: 'Contrôle', executor: 'fake', requestedExecutor: 'codex', model: 'codex-x', path: 'par0[1]', phase: 'Préparation' },
        { label: 'Synthèse', executor: 'fake', requestedExecutor: 'opencode', model: 'opencode/model-x', path: 'par0[2]', phase: 'Préparation' },
      ];
      expect(agents).toHaveLength(descriptions.length);
      for (const [index, call] of descriptions.entries()) {
        expect(agents[index]).toMatchObject({ call, canWrite: false, cwd: dir, permissions: { mode: 'read-only', tools: { allow: [] } } });
        expect(agents[index]).not.toHaveProperty('isolation');
      }
      expect(events.at(-2)).toMatchObject({ type: 'run.end', simulated: true, status: 'completed' });
      expect(events.at(-1)).toMatchObject({
        type: 'run.result', simulated: true, status: 'completed', result: ['fake: Recherche', { files: [] }, 'fake: Synthèse'],
        agents: descriptions.map((call) => ({ ...call, status: 'ok', canWrite: false })),
        usage: { input: 0, output: 0 },
      });
    });
  });

  it('uses a built-in FakeExecutor even when a caller supplies another executor', async () => {
    const respond = vi.fn(() => { throw new Error('must never call the supplied executor'); });
    const result = await runWorkflow({
      script: script(`return await agent('query', { dw: { executor: 'codex' } });`),
      simulate: true,
      executors: [new FakeExecutor({ id: 'codex', respond })],
      defaultExecutor: 'codex',
      permissionsConfig: { executors: { codex: { enabled: false, models: [] } } },
    });
    expect(result).toMatchObject({ simulated: true, result: 'fake: query', agents: [{ executor: 'fake', requestedExecutor: 'codex', canWrite: false }] });
    expect(respond).not.toHaveBeenCalled();
  });

  it('resumes its own journal and rejects mixed modes without appending a generation', async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, 'mixed.js');
      const journalDir = join(dir, 'runs');
      await writeFile(file, workflow);
      const options = ['--journal-dir', journalDir, '--cwd', dir];
      const first = await cli(['run', file, '--simulate', ...options]);
      expect(first.code).toBe(0);
      const { runId, journal } = JSON.parse(first.stdout);
      const before = await readFile(journal.path, 'utf8');
      const unexpected = await cli(['resume', runId, file, '--executor', 'fake', ...options]);
      expect(unexpected.code).toBe(1);
      expect(JSON.parse(unexpected.stdout).error.code).toBe('JOURNAL_MODE_MISMATCH');
      expect(await readFile(journal.path, 'utf8')).toBe(before);

      const second = await cli(['resume', runId, file, '--simulate', '--executor', 'fake', ...options, '--events']);
      expect(second.code).toBe(0);
      const events = records(second.stdout);
      expect(events.filter((event) => event.type === 'agent.cached')).toHaveLength(3);
      expect(events.some((event) => event.type === 'agent.start')).toBe(false);
      const inspect = await cli(['inspect', runId, '--journal-dir', journalDir]);
      expect(JSON.parse(inspect.stdout)).toMatchObject({
        generations: [{ simulated: true, started: 3, reused: 0 }, { simulated: true, started: 0, reused: 3 }],
        replayEntries: expect.arrayContaining([expect.objectContaining({ requestedExecutor: 'claude-code', canWrite: false })]),
      });
      const history = await cli(['runs', '--journal-dir', journalDir]);
      expect(JSON.parse(history.stdout)).toMatchObject({ runs: [{ runId, simulated: true, unfinishedWriters: 0 }] });

      await writeFile(file, workflow.replace("'Recherche'", "'Recherche affinée'"));
      const revised = await cli(['resume', runId, file, '--simulate', ...options]);
      expect(revised.code).toBe(0);
      expect(JSON.parse(revised.stdout)).toMatchObject({
        result: ['fake: Recherche affinée', { files: [] }, 'fake: Synthèse'],
        agents: [{ label: 'Recherche affinée', status: 'ok' }, { status: 'cached' }, { status: 'cached' }],
      });
    });
  });

  it('keeps existing fake runs resumable and keeps their journals outside simulation mode', async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, 'ordinary.js');
      await writeFile(file, script("return await agent('ordinary');"));
      const options = ['--journal-dir', join(dir, 'runs'), '--executor', 'fake', '--cwd', dir];
      const first = await cli(['run', file, ...options]);
      expect(first.code).toBe(0);
      const saved = JSON.parse(first.stdout);
      expect(saved).not.toHaveProperty('simulated');
      expect(saved.agents[0]).toMatchObject({ executor: 'fake', status: 'ok', canWrite: true });
      const attemptedSimulation = await cli(['resume', saved.runId, file, '--simulate', ...options]);
      expect(attemptedSimulation.code).toBe(1);
      expect(JSON.parse(attemptedSimulation.stdout)).toMatchObject({ simulated: true, error: { code: 'JOURNAL_MODE_MISMATCH' } });
      const ordinaryResume = await cli(['resume', saved.runId, file, ...options]);
      expect(ordinaryResume.code).toBe(0);
      expect(JSON.parse(ordinaryResume.stdout)).toMatchObject({ agents: [{ status: 'cached', canWrite: true }] });

      await writeFile(file, workflow);
      const wrongHarness = await cli(['run', file, ...options]);
      expect(JSON.parse(wrongHarness.stdout)).toMatchObject({ issues: [{ error: { code: 'UNKNOWN_EXECUTOR' } }, { error: { code: 'UNKNOWN_EXECUTOR' } }, { error: { code: 'UNKNOWN_EXECUTOR' } }] });
    });
  });
});
