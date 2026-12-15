import { describe, expect, it } from 'vitest';
import { ScriptLoadError } from '../../src/errors.js';
import { FakeExecutor } from '../../src/executor/fake.js';
import { runWorkflow } from '../../src/run.js';
import { loadScript } from '../../src/script/load.js';
import { run, runFailing, script } from '../helpers.js';

function issuesOf(source: string) {
  try {
    loadScript(source);
  } catch (error) {
    if (error instanceof ScriptLoadError) return error.issues;
    throw error;
  }
  return [];
}

function codesOf(source: string): string[] {
  return issuesOf(source).map((issue) => issue.code);
}

describe('script structure: export const meta', () => {
  it('accepts name and description, with optional whenToUse and phases', () => {
    const loaded = loadScript(`export const meta = {
      name: 'audit',
      description: 'Audit things',
      whenToUse: 'when auditing',
      phases: [{ title: 'Scan', detail: 'scan files' }, { title: 'Fix', model: 'opus' }],
    }
    return 1`);
    expect(loaded.meta).toEqual({
      name: 'audit',
      description: 'Audit things',
      whenToUse: 'when auditing',
      phases: [{ title: 'Scan', detail: 'scan files' }, { title: 'Fix', model: 'opus' }],
    });
  });

  it('requires the meta export', () => {
    expect(codesOf('return 1')).toEqual(['META_MISSING']);
  });

  it('requires name and description', () => {
    expect(codesOf("export const meta = { description: 'd' }")).toEqual(['META_INVALID']);
    expect(codesOf("export const meta = { name: 'n' }")).toEqual(['META_INVALID']);
    expect(codesOf("export const meta = { name: 'n', description: 'd', phases: [{ detail: 'x' }] }")).toEqual(['META_INVALID']);
  });

  it.each([
    ['a variable', "const d = 'x'\nexport const meta = { name: 'n', description: d }"],
    ['a function call', "export const meta = { name: 'n', description: String('d') }"],
    ['a spread', "const base = {}\nexport const meta = { ...base, name: 'n', description: 'd' }"],
    ['template interpolation', "const x = 1\nexport const meta = { name: `n${x}`, description: 'd' }"],
    ['a shorthand property', "const name = 'n'\nexport const meta = { name, description: 'd' }"],
    ['a computed key', "export const meta = { ['name']: 'n', description: 'd' }"],
    ['a getter', "export const meta = { get name() { return 'n' }, description: 'd' }"],
    ['a non-object initializer', 'export const meta = makeMeta()'],
  ])('refuses %s in meta', (_what, source) => {
    expect(codesOf(source)).toContain('META_NOT_LITERAL');
  });

  it('accepts a template string without interpolation and negative numbers', () => {
    const loaded = loadScript('export const meta = { name: `n`, description: `d`, order: -1 }');
    expect(loaded.meta).toMatchObject({ name: 'n', description: 'd', order: -1 });
  });

  it('refuses other exports and non-const meta', () => {
    expect(codesOf(`${script('')}\nexport const other = 1`)).toContain('UNSUPPORTED_EXPORT');
    expect(codesOf(`${script('')}\nexport default 1`)).toContain('UNSUPPORTED_EXPORT');
    expect(codesOf("export let meta = { name: 'n', description: 'd' }")).toContain('META_INVALID');
  });

  it('refuses import(), static import, import.meta and require', () => {
    expect(codesOf(script("const m = await import('node:fs')"))).toEqual(['FORBIDDEN_MODULE']);
    expect(codesOf(`import fs from 'node:fs'\n${script('')}`)).toEqual(['FORBIDDEN_MODULE']);
    expect(codesOf(script("const fs = require('node:fs')"))).toEqual(['FORBIDDEN_MODULE']);
    expect(codesOf(script('const u = import.meta.url'))).toEqual(['FORBIDDEN_MODULE']);
  });

  it('rejects a script with import() before it starts', async () => {
    const executor = new FakeExecutor();
    const events: unknown[] = [];
    await expect(
      runWorkflow({ script: script("await agent('x')\nawait import('node:fs')"), executors: [executor], onEvent: (e) => events.push(e) }),
    ).rejects.toBeInstanceOf(ScriptLoadError);
    expect(executor.calls).toHaveLength(0);
    expect(events).toHaveLength(0);
  });

  it('is plain JavaScript: TypeScript syntax fails to parse', () => {
    expect(codesOf(script('const files: string[] = []'))).toEqual(['SCRIPT_SYNTAX']);
  });

  it('reports every problem at once, with positions', () => {
    const issues = issuesOf(script("const a = Date.now()\nconst b = Math.random()\nrequire('x')"));
    expect(issues.map((i) => [i.code, i.line])).toEqual([
      ['NONDETERMINISTIC', 2],
      ['NONDETERMINISTIC', 3],
      ['FORBIDDEN_MODULE', 4],
    ]);
  });
});

describe('static determinism check', () => {
  it.each([
    ['Date.now()', 'Date.now()'],
    ["Date['now']()", "Date['now']()"],
    ['Math.random()', 'Math.random()'],
    ['new Date()', 'new Date()'],
    ['new Date without parentheses', 'new Date'],
    ['Date()', 'Date()'],
    ['an alias of Date.now', 'const now = Date.now'],
  ])('refuses %s before the run', (_what, code) => {
    expect(codesOf(script(code))).toEqual(['NONDETERMINISTIC']);
  });

  it('accepts new Date(x), Date.parse and Date.UTC', () => {
    expect(codesOf(script("new Date(0); new Date('2020-01-01'); Date.parse('2020-01-01'); Date.UTC(2020, 0, 1)"))).toEqual([]);
  });
});

describe('script body', () => {
  it('supports top-level await and top-level return', async () => {
    const result = await run("const x = await agent('hello')\nreturn { x }");
    expect(result.result).toEqual({ x: 'fake: hello' });
  });

  it('keeps meta readable as a constant of the body', async () => {
    const result = await run('return meta.name');
    expect(result.result).toBe('test');
  });

  it('keeps script line numbers in runtime stack traces', async () => {
    const { error } = await runFailing("const a = 1\nthrow new Error('boom')");
    expect(error.message).toContain('boom');
    expect(error.scriptStack).toContain('inline-workflow.js:3');
  });

  it('accepts a hashbang line', async () => {
    const result = await runWorkflow({
      script: `#!/usr/bin/env dw\n${script('return 7')}`,
      executors: [new FakeExecutor()],
    });
    expect(result.result).toBe(7);
  });
});
