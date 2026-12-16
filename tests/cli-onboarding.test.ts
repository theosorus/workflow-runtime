import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { checkScript, chooseCommand, demoSource, writeStarter } from '../src/cli/onboarding.js';
import { FakeExecutor } from '../src/executor/fake.js';
import { runWorkflow } from '../src/run.js';
import { withTempDir } from './helpers.js';

function menuInput() {
  const input = new PassThrough();
  const output = new PassThrough();
  output.setEncoding('utf8');
  let text = '';
  output.on('data', (chunk: string) => { text += chunk; });
  return { input, output, text: () => text };
}

describe('onboarding scripts', () => {
  it('creates a script that can be checked and runs the bundled demo with read-only fake agents', async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, 'checklist.js');
      await writeStarter(path);
      expect(await readFile(path, 'utf8')).toBe(demoSource);
      expect(await checkScript(path)).toMatchObject({ name: 'checklist-projet', phases: [{ title: 'Relecture' }] });
      const executor = new FakeExecutor();
      const result = await runWorkflow({ script: demoSource, executors: [executor], args: { focus: 'Documentation de démarrage' } });
      expect(result.result).toEqual({
        focus: 'Documentation de démarrage',
        documentation: 'fake: Documentation',
        tests: 'fake: Tests',
      });
      expect(result.agents.map(({ canWrite }) => canWrite)).toEqual([false, false]);
      expect(result.usage.output).toBe(0);
    });
  });

  it('does not overwrite an existing starter file', async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, 'workflow.js');
      const attempts = await Promise.allSettled([writeStarter(path), writeStarter(path)]);
      expect(attempts.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
      await writeFile(path, '// My own workflow\n');
      await expect(writeStarter(path)).rejects.toMatchObject({ code: 'EEXIST' });
      expect(await readFile(path, 'utf8')).toBe('// My own workflow\n');
    });
  });

  it('loads and validates a script without evaluating its body', async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, 'workflow.js');
      await writeFile(path, 'export const meta = { name: "sample", description: "example" };\nthrow new Error("not executed");\n');
      expect(await checkScript(path)).toEqual({ name: 'sample', description: 'example' });
      await writeFile(path, 'export const meta = { name: "sample" };\n');
      await expect(checkScript(path)).rejects.toMatchObject({ code: 'META_INVALID' });
    });
  });
});

describe('French CLI menu', () => {
  it('chooses the demo on a blank line', async () => {
    const { input, output, text } = menuInput();
    const selection = chooseCommand(input, output);
    input.end('\n');
    expect(await selection).toEqual(['demo']);
    expect(text()).toContain('[1]');
  });

  it.each([
    ['2\n\n', ['init', 'workflow.js']],
    ['3\nmon workflow.js\n', ['check', 'mon workflow.js']],
    ['4\nmon workflow.js\n\n', ['run', 'mon workflow.js', '--executor', 'fake']],
    ['4\n\n2\nopenai/test-model\n', ['run', 'workflow.js', '--executor', 'opencode', '--model', 'openai/test-model']],
    ['4\n\n?\nclaude-code\n\n', ['run', 'workflow.js', '--executor', 'claude-code']],
    ['4\n\n4\n\n', ['run', 'workflow.js', '--executor', 'codex']],
    ['5\n', ['runs']],
    ['?\n6\n', ['--help']],
  ] as const)('reads menu choices and paths as ordinary CLI arguments', async (lines, expected) => {
    const { input, output } = menuInput();
    const selection = chooseCommand(input, output);
    input.end(lines);
    expect(await selection).toEqual(expected);
  });

  it.each(['', '0\n', '2\n', '4\n\n0\n', '4\n\n2\n'])('closes on EOF or quit without launching a command', async (lines) => {
    const { input, output } = menuInput();
    const selection = chooseCommand(input, output);
    input.end(lines);
    expect(await selection).toBeUndefined();
    expect(input.listenerCount('data')).toBe(0);
  });

  it('removes its stream listener on cancellation', async () => {
    const { input, output } = menuInput();
    const controller = new AbortController();
    const selection = chooseCommand(input, output, controller.signal);
    controller.abort();
    expect(await selection).toBeUndefined();
    expect(input.listenerCount('data')).toBe(0);
  });

  it('restores terminal mode when Ctrl-C closes the menu', async () => {
    const input = Object.assign(new PassThrough(), {
      isTTY: true,
      isRaw: false,
      setRawMode(raw: boolean) {
        this.isRaw = raw;
        return this;
      },
    });
    const output = Object.assign(new PassThrough(), { isTTY: true, columns: 80 });
    const selection = chooseCommand(input, output);
    expect(input.isRaw).toBe(true);
    input.write('\u0003');
    expect(await selection).toBeUndefined();
    expect(input.isRaw).toBe(false);
  });
});
