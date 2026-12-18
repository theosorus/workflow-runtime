import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from '../../src/cli.js';
import { ScriptLoadError } from '../../src/errors.js';
import { loadScript } from '../../src/script/load.js';
import { META, script, withTempDir } from '../helpers.js';

function issues(options: string, knownExecutors?: string[]) {
  try {
    loadScript(script(`return agent('x', ${options})`), knownExecutors === undefined ? {} : { knownExecutors });
    return [];
  } catch (error) {
    if (!(error instanceof ScriptLoadError)) throw error;
    return error.issues;
  }
}

describe('static check of literal dw options (D21)', () => {
  it.each([
    ['{ dw: { engine: "codex" } }', 'Écris dw.executor'],
    ['{ dw: { model: "gpt" } }', 'directement dans les options de agent()'],
    ['{ dw: { executr: "codex" } }', 'Écris dw.executor.'],
    ['{ dw: { readOnly: true } }', 'permissions: { mode: "read-only" }'],
    ['{ dw: { tools: ["read"] } }', 'tools: { allow: ["read"] }'],
    ['{ dw: { mcp: ["docs"] } }', 'dw.mcpServers'],
    ['{ dw: { autre: 1 } }', 'Champs acceptés : executor, permissions, skills, mcpServers.'],
    ['{ dw: "codex" }', 'dw doit être un objet'],
    ['{ dw: { harness: "" } }', 'dw.harness doit être l’identifiant d’un harnais'],
    ['{ dw: { permissions: "read-only" } }', 'dw.permissions doit être un objet'],
    ['{ dw: { permissions: { mode: "readonly" } } }', 'pas "readonly". Écris "read-only".'],
    ['{ dw: { permissions: { mode: "admin" } } }', 'pas "admin".'],
    ['{ dw: { permissions: { allow: ["read"] } } }', 'dans dw.permissions.tools'],
    ['{ dw: { permissions: { tools: { only: [] } } } }', 'Champs acceptés : allow, deny.'],
    ['{ dw: { permissions: { tools: ["read"] } } }', 'dw.permissions.tools doit être un objet'],
  ])('explains %s', (options, message) => {
    expect(issues(options)).toMatchObject([{ code: 'INVALID_OPTION', line: 2, column: expect.any(Number), message: expect.stringContaining(message) }]);
  });

  it.each([
    '{ dw: { harness: "codex", executor: "opencode", permissions: { mode: "read-only", tools: { allow: ["read"], deny: [] } }, skills: [], mcpServers: [] } }',
    '{ dw: null }', '{ dw: { permissions: { mode: null } } }', '{ dw: shared }', '{ dw: { ...shared, engine: 1 } }',
    '{ dw: { [name]: 1, engine: 1 } }', '{ dw: { engine: 1 }, ...shared }', '{ dw: { executor: pick() } }', '{ dw: { executor: `${a}-code` } }',
    '{ dw: { permissions: { mode: choice } } }', '...options', '{ harness: "codex" }',
  ])('leaves %s to the runtime', (options) => {
    expect(issues(options, ['codex', 'opencode'])).toEqual([]);
  });

  it('checks harness ids only against the list of the caller', () => {
    expect(issues('{ dw: { executor: "custom" } }')).toEqual([]);
    const known = ['fake', 'claude-code', 'codex', 'opencode'];
    expect(issues('{ dw: { executor: "claude" } }', known)).toEqual([]);
    expect(issues('{ dw: { executor: "Claude Code" } }', known)).toMatchObject([{ message: 'harnais « Claude Code » inconnu. Écris "claude-code".' }]);
    expect(issues('{ dw: { harness: "gemini" } }', known)).toMatchObject([
      { message: 'harnais « gemini » inconnu. Harnais disponibles : claude-code, codex, opencode.' },
    ]);
  });

  it('refuses the script in check, graph and run before any agent starts', async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, 'workflow.js');
      await writeFile(file, `${META}\nawait agent('a')\nreturn agent('b', {\n  dw: { executor: 'gemini' },\n})`);
      for (const argv of [['check', file], ['graph', file], ['run', file, '--simulate']]) {
        let stdout = '';
        const code = await main([...argv, '--json'], { stdout: (text) => { stdout += text; }, stderr: () => {} });
        expect(code).toBe(1);
        const value = JSON.parse(stdout);
        expect(value.error.issues).toMatchObject([{ code: 'INVALID_OPTION', line: 4, column: 18 }]);
        expect(value).not.toHaveProperty('runId');
      }
    });
  });
});

describe('agent settings in the graph', () => {
  it('describes the harness under its canonical name and range', async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, 'workflow.js');
      const source = `${META}
await agent('a', { effort: 'high', isolation: 'worktree', dw: { harness: 'claude', permissions: { mode: 'read-only' } } })
await agent('b', { effort: 3, dw: { harness: 'codex', executor: 'opencode', permissions: { mode: 'write' } } })
await agent('c', { effort: level, dw: { ...shared, harness: 'codex', permissions: { mode } } })
return agent('d')`;
      await writeFile(file, source);
      let stdout = '';
      expect(await main(['graph', file, '--json'], { stdout: (text) => { stdout += text; }, stderr: () => {} })).toBe(0);
      const [a, b, c, d] = JSON.parse(stdout).nodes.map((node: { agent: Record<string, never> }) => node.agent);
      expect(a).toMatchObject({ executor: 'claude-code', effort: 'high', isolation: 'worktree', access: 'read-only' });
      const fields = a.objects.dw.fields;
      expect(Object.keys(fields).sort()).toEqual(['executor', 'permissions']);
      expect(fields.executor.text).toBe('claude-code');
      expect(source.slice(fields.executor.start, fields.executor.end)).toBe("'claude'");
      expect(b).toMatchObject({ executor: 'opencode', effort: 3, access: 'write' });
      expect(Object.keys(b.objects.dw.fields).sort()).toEqual(['executor', 'harness', 'permissions']);
      for (const key of ['executor', 'effort', 'isolation', 'access']) {
        expect(c).not.toHaveProperty(key);
        expect(d).not.toHaveProperty(key);
      }
    });
  });
});
