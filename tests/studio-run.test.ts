import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';
import { FakeExecutor } from '../src/executor/fake.js';
import { NoReuseJournal } from '../src/journal/no-reuse.js';
import { RunFailedError, runWorkflow } from '../src/run.js';
import { defaultForm, insertText, moveCursor, runCommand } from '../src/cli/studio/form.js';
import { StudioRunFeed } from '../src/cli/studio/run.js';
import type { StudioEditor, StudioRun } from '../src/cli/studio/types.js';

describe('studio run bridge', () => {
  it('projects the actual CLI stream into a completed run with a visible result', async () => {
    const run: StudioRun = {
      title: 'Démo', demo: true, executor: 'fake', state: 'running', startedAt: 0,
      budget: null, input: 0, output: 0, agents: [], activity: [],
    };
    const feed = new StudioRunFeed(run);
    const code = await main(['demo', '--events'], {
      stdout: (line) => feed.receive(line),
      stderr: (line) => feed.log(line),
    });
    expect(code).toBe(0);
    expect(feed.receivedResult).toBe(true);
    expect(run).toMatchObject({
      state: 'completed', phase: 'Relecture', output: 0,
      agents: [{ label: 'Documentation', status: 'ok' }, { label: 'Tests', status: 'ok' }],
      result: { documentation: 'fake: Documentation', tests: 'fake: Tests' },
    });
    expect(run.id).toMatch(/^wf_/);
  });

  it('shows a call interrupted while waiting for the journal decision', async () => {
    const view: StudioRun = {
      title: 'Arrêt', demo: false, executor: 'fake', state: 'running', startedAt: 0,
      budget: null, input: 0, output: 0, agents: [], activity: [],
    };
    const feed = new StudioRunFeed(view);
    const controller = new AbortController();
    const journal = new NoReuseJournal();
    journal.begin = async () => {
      controller.abort();
      return new Promise(() => {});
    };
    const result = await runWorkflow({
      script: 'export const meta = { name: "arrêt", description: "Attente du journal" }; return agent("attente");',
      executors: [new FakeExecutor()], journal, signal: controller.signal,
      onEvent: (event) => feed.receive(JSON.stringify(event)),
    }).catch((error: unknown) => error);
    expect(result).toBeInstanceOf(RunFailedError);
    const failed = result as RunFailedError;
    expect(failed.agents).toMatchObject([{ label: 'attente', status: 'running' }]);
    feed.receive(JSON.stringify({ type: 'run.result', status: failed.status, exitCode: 130, agents: failed.agents }));
    expect(view).toMatchObject({ state: 'aborted', agents: [{ label: 'attente', status: 'unfinished', output: 0 }] });
  });

  it('uses the same CLI options for a newly configured run and its resume', () => {
    const cwd = join(process.cwd(), 'example');
    const journal = join(cwd, '.dw', 'runs');
    const form = {
      ...defaultForm(cwd, 'workflows/build.workflow.js'),
      executor: 'opencode' as const, model: 'opencode/big-pickle', args: '@test inputs.json',
    };
    const [command, script, ...options] = runCommand(form, cwd, journal);
    const resume = runCommand({ ...form, resumeId: 'wf_example' }, cwd, journal);
    expect([command, script]).toEqual(['run', join(cwd, 'workflows', 'build.workflow.js')]);
    expect(resume).toEqual(['resume', 'wf_example', script, ...options]);
    expect(options).toEqual(expect.arrayContaining(['--events', '--model', form.model, '--args', `@${join(cwd, 'test inputs.json')}`]));
    expect(() => runCommand({ ...form, args: '{invalid' }, cwd, journal)).toThrow(/JSON valide/);
  });

  it('keeps a cursor on character boundaries while editing a field', () => {
    const editor: StudioEditor = { field: 'script', title: 'Script', value: 'une🚀voie', cursor: 9 };
    moveCursor(editor, 'home');
    moveCursor(editor, 'right');
    moveCursor(editor, 'right');
    moveCursor(editor, 'right');
    moveCursor(editor, 'right');
    moveCursor(editor, 'backspace');
    insertText(editor, ' belle ');
    expect(editor.value).toBe('une belle voie');
    expect(editor.cursor).toBe(10);
  });
});
