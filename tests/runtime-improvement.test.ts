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
  it('keeps durable findings after a timeout and prepares an applicable diff on the next revision', async () => {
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
        import {readFile} from 'node:fs/promises';
        if (process.argv[2] === 'inspect') {
          console.log(JSON.stringify({ replayEntries: [
            { status: 'ok', label: 'Régressions', value: { findings: [${JSON.stringify({ ...finding, line: 1 })}] } },
            { status: 'error', label: 'Comportement' },
          ] }));
        } else if ((await readFile('src/cli/studio/run.ts','utf8')).includes('45')) {
          const wait = setInterval(() => {}, 10000);
          process.once('SIGTERM', () => {
            clearInterval(wait);
            console.log(JSON.stringify({ type: 'run.result', runId: 'wf_budget', status: 'aborted', exitCode: 143,
              error: { code: 'ABORTED', message: 'Budget requested stop' }, usage: {input: 3, output: 12},
            }));
            process.exitCode = 143;
          });
          console.log(JSON.stringify({ type: 'agent.start', call: { callId: 'a0', label: 'Comportement' } }));
          console.log(JSON.stringify({ type: 'agent.usage', call: { callId: 'a0', label: 'Comportement' }, usage: { input: 3, output: 12 } }));
        } else if ((await readFile('src/cli/studio/run.ts','utf8')).includes('42')) {
          console.log(JSON.stringify({ type: 'run.start', runId: 'wf_probe' }));
          console.log(JSON.stringify({ type: 'run.result', runId: 'wf_probe', status: 'failed', exitCode: 1,
            error: { code: 'RUN_TIMEOUT', message: 'Audit timed out' },
          }));
          process.exitCode = 1;
        } else {
          const input = JSON.parse(await readFile(process.argv[process.argv.indexOf('--args') + 1].slice(1), 'utf8'));
          if (input.previous[0]?.title !== ${JSON.stringify(finding.title)}) throw new Error('Previous findings missing');
          console.log(JSON.stringify({ type: 'run.result', runId: 'wf_candidate', status: 'completed', exitCode: 0,
            agents: [{ status: 'ok' }, { status: 'ok' }],
            result: {
              version: 1, focus: input.focus, revision: input.revision, reviews: [],
              recommendation: { decision: 'proposer', file: 'src/cli/studio/run.ts',
                reason: 'A change to review', before: 'export const answer = 43;', after: 'export const answer = 44;',
                check: 'Check the exported constant' },
            },
          }));
        }
      `);
      await exec('git', ['init', '-q'], { cwd: repo });
      const commit = async (label: string) => {
        await exec('git', ['add', '.'], { cwd: repo });
        await exec('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false',
          '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', label], { cwd: repo });
      };
      await commit('fixture');
      const output = join(temp, 'reports');
      const result = await exec(process.execPath, ['scripts/improve-runtime.ts', '--output', output, '--replay'], { cwd: repo })
        .catch((error: { code: number; stdout: string }) => error);
      expect(result).toMatchObject({ code: 1 });
      const summary = JSON.parse(result.stdout.trim()) as { path: string; revision: string };
      const report = JSON.parse(await readFile(summary.path, 'utf8')) as unknown;
      expect(report).toMatchObject({
        status: 'partial', snapshotUnchanged: true, error: 'Audit timed out',
        run: { runId: 'wf_probe' }, findings: [{ file: finding.file, line: 1, lane: 'Régressions' }],
      });
      expect(report).not.toHaveProperty('replay');
      const duplicate = await exec(process.execPath, ['scripts/improve-runtime.ts', '--output', output], { cwd: repo })
        .catch((error: { code: number; stdout: string }) => error);
      expect(duplicate).toMatchObject({ code: 1 });
      expect(JSON.parse(duplicate.stdout.trim())).toMatchObject({ status: 'partial', path: summary.path, reused: true });

      const checkedFile = join(repo, 'src/cli/studio/run.ts');
      await writeFile(checkedFile, 'export const answer = 43;\n');
      await commit('change');
      const candidate = await exec(process.execPath, ['scripts/improve-runtime.ts', '--output', output], { cwd: repo });
      const candidatePath = (JSON.parse(candidate.stdout.trim()) as { path: string }).path;
      expect(JSON.parse(await readFile(candidatePath, 'utf8'))).toMatchObject({
        status: 'completed', previousRevision: summary.revision,
        candidate: { status: 'prepared', patch: 'candidate.patch', file: finding.file },
      });
      expect(await readFile(join(candidatePath, '..', 'candidate.patch'), 'utf8')).toContain('+export const answer = 44;');
      expect(await readFile(checkedFile, 'utf8')).toBe('export const answer = 43;\n');

      await writeFile(checkedFile, 'export const answer = 45;\n');
      await commit('observed budget');
      const stopped = await exec(process.execPath,
        ['scripts/improve-runtime.ts', '--output', output, '--budget', '10', '--file', finding.file, '--line', '1'], { cwd: repo })
        .catch((error: { code: number; stdout: string }) => error);
      expect(stopped).toMatchObject({ code: 1 });
      const stoppedPath = (JSON.parse(stopped.stdout.trim()) as { path: string }).path;
      expect(JSON.parse(await readFile(stoppedPath, 'utf8'))).toMatchObject({
        status: 'partial', budgetStop: { threshold: 10, observed: 12 },
        run: { runId: 'wf_budget', status: 'aborted', usage: { output: 12 } },
      });
    });
  }, 15_000);
});
