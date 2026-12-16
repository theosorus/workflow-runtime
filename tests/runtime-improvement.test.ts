import { execFile } from 'node:child_process';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { FakeExecutor } from '../src/executor/fake.js';
import { runWorkflow } from '../src/run.js';
import { withTempDir } from './helpers.js';

const scriptPath = fileURLToPath(new URL('../workflows/runtime-improvement.workflow.js', import.meta.url));
const runnerPath = fileURLToPath(new URL('../scripts/improve-runtime.ts', import.meta.url));
const exec = promisify(execFile);
const finding = {
  file: 'src/cli/studio/run.ts', line: 21, title: 'État du résultat',
  impact: 'Un résultat peut manquer dans le bilan.',
  check: 'Vérifier la transition entre deux résultats.',
};

describe('runtime improvement workflow', () => {
  it('runs the two audits and passes their evidence to an independent review', async () => {
    const executor = new FakeExecutor({
      respond(request) {
        if (request.label === 'Contre-revue') return { structured: {
          decision: 'observer', reason: 'La preuve reste insuffisante.', file: '', before: '', after: '', check: '',
        } };
        return { structured: { findings: request.label === 'Comportement' ? [finding] : [] } };
      },
    });
    const run = await runWorkflow({ scriptPath, executors: [executor], budget: 1000, args: { revision: 'test' } });
    expect(run.result).toMatchObject({ revision: 'test', recommendation: { decision: 'observer' } });
    expect(executor.calls.map((call) => call.request.label)).toEqual(['Comportement', 'Régressions', 'Contre-revue']);
    expect(executor.calls.at(-1)?.request.prompt).toContain(finding.title);
    expect(executor.calls.every(({ request }) => request.permissions.mode === 'read-only')).toBe(true);
  });

  it('avoids the review when the audits find nothing or the budget is exhausted', async () => {
    const empty = new FakeExecutor();
    const noFindings = await runWorkflow({ scriptPath, executors: [empty], budget: 1000 });
    expect(noFindings.result).toMatchObject({ recommendation: null });
    expect(empty.calls).toHaveLength(2);

    const exhausted = new FakeExecutor({ respond: () => ({ structured: { findings: [finding] }, usage: { output: 10 } }) });
    const limited = await runWorkflow({ scriptPath, executors: [exhausted], budget: 10, concurrency: 2 });
    expect(limited.result).toMatchObject({ recommendation: null });
    expect(exhausted.calls.every(({ request }) => request.label !== 'Contre-revue')).toBe(true);
  });

  it('keeps a single read tool when supplied with excerpts', async () => {
    const executor = new FakeExecutor();
    await runWorkflow({
      scriptPath, executors: [executor],
      args: { excerpts: [{ file: finding.file, firstLine: 1, lastLine: 1, code: 'export const value = 42;' }] },
    });
    expect(executor.calls).toHaveLength(2);
    expect(executor.calls[0]?.request.prompt).toContain('export const value = 42;');
    expect(executor.calls.every(({ request }) => request.permissions.tools?.allow?.join() === 'read')).toBe(true);
  });
});

describe('runtime improvement monitor', () => {
  it('keeps an audit finding from the durable journal when the run times out', async () => {
    await withTempDir(async (temp) => {
      const repo = join(temp, 'repo');
      const paths = ['scripts', 'src/cli/studio', 'workflows'];
      for (const path of paths) await mkdir(join(repo, path), { recursive: true });
      await copyFile(runnerPath, join(repo, 'scripts/improve-runtime.ts'));
      await copyFile(scriptPath, join(repo, 'workflows/runtime-improvement.workflow.js'));
      await writeFile(join(repo, 'src/cli/studio/run.ts'), 'export const answer = 42;\n');
      await writeFile(join(repo, 'package.json'), JSON.stringify({
        name: 'dw-improvement-test', version: '1.0.0', type: 'module', private: true,
        scripts: { typecheck: 'node --check stub.js', test: 'node --check stub.js', build: 'node build.js' },
      }));
      await writeFile(join(repo, 'package-lock.json'), JSON.stringify({
        name: 'dw-improvement-test', version: '1.0.0', lockfileVersion: 3,
        packages: { '': { name: 'dw-improvement-test', version: '1.0.0' } },
      }));
      await writeFile(join(repo, 'build.js'), "import {mkdir,copyFile} from 'node:fs/promises';\nawait mkdir('dist'); await copyFile('stub.js','dist/cli.js');");
      await writeFile(join(repo, 'stub.js'), `
        if (process.argv[2] === 'inspect') {
          console.log(JSON.stringify({ replayEntries: [
            { status: 'ok', label: 'Régressions', value: { findings: [${JSON.stringify({ ...finding, line: 1 })}] } },
            { status: 'error', label: 'Comportement' },
          ] }));
        } else {
          console.log(JSON.stringify({ type: 'run.start', runId: 'wf_probe' }));
          console.log(JSON.stringify({ type: 'run.result', runId: 'wf_probe', status: 'failed', exitCode: 1,
            error: { code: 'RUN_TIMEOUT', message: 'Audit timed out' },
          }));
          process.exitCode = 1;
        }
      `);
      await exec('git', ['init', '-q'], { cwd: repo });
      await exec('git', ['add', '.'], { cwd: repo });
      await exec('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false',
        '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'fixture'], { cwd: repo });
      const output = join(temp, 'reports');
      const result = await exec(process.execPath, ['scripts/improve-runtime.ts', '--output', output, '--replay'], { cwd: repo })
        .catch((error: { code: number; stdout: string }) => error);
      expect(result).toMatchObject({ code: 1 });
      const summary = JSON.parse(result.stdout.trim()) as { path: string };
      const report = JSON.parse(await readFile(summary.path, 'utf8')) as unknown;
      expect(report).toMatchObject({
        status: 'partial', snapshotUnchanged: true, error: 'Audit timed out',
        run: { runId: 'wf_probe' }, findings: [{ file: finding.file, line: 1, lane: 'Régressions' }],
      });
      expect(report).not.toHaveProperty('replay');
    });
  }, 15_000);
});
