import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { codexProfile } from '../../src/executor/codex-profile.js';
import { CodexExecutor } from '../../src/executor/codex.js';
import { createBuiltinExecutor } from '../../src/executor/configuration.js';
import { FakeExecutor } from '../../src/executor/fake.js';
import { OpenCodeExecutor } from '../../src/executor/opencode.js';
import { openCodeProfile } from '../../src/executor/opencode-profile.js';
import { applyProfile, readHarnessConfiguration } from '../../src/executor/profile.js';
import { runWorkflow } from '../../src/run.js';
import { script, withTempDir } from '../helpers.js';

describe('harness profiles', () => {
  it('applies the most restrictive mode and tool lists and keeps only authorized servers', () => {
    const configuration = readHarnessConfiguration(JSON.stringify({
      version: 1,
      executors: {
        codex: {
          permissions: { tools: { allow: ['read', 'grep'], deny: ['bash'] } },
          mcpServers: { docs: { url: 'http://localhost:4001/mcp' }, local: { command: '/bin/false' } },
        },
      },
    }));
    const profile = configuration?.executors.codex;
    const input = { prompt: 'Objective', permissions: { mode: 'write' as const, tools: { allow: ['Read', 'write'], deny: ['todo'] } } };
    const prepared = applyProfile(input, { mcpServers: ['docs'] }, profile, undefined);
    expect(prepared.permissions).toEqual({ mode: 'write', tools: { allow: ['Read'], deny: ['todo', 'bash'] } });
    expect(prepared.mcpServers).toEqual({ docs: { url: 'http://localhost:4001/mcp' } });
    const readOnly = applyProfile(input, {}, { ...profile, permissions: { mode: 'read-only' } }, undefined);
    expect(readOnly).toMatchObject({ mcpServers: {}, mcpRemoved: true, permissions: { mode: 'read-only' } });
    expect(() => applyProfile(input, { mcpServers: ['unavailable'] }, profile, undefined)).toThrow('profil du harnais');
  });

  it('uses skill content in the call and invalidates journal reuse after a skill change', async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, 'SKILL.md');
      await writeFile(path, '# First instruction');
      const executor = Object.assign(new FakeExecutor(), {
        prepare(input: Parameters<typeof applyProfile>[0], selection: Parameters<typeof applyProfile>[1]) {
          return applyProfile(input, selection, { skills: [{ name: 'guide', path }] }, 'revision');
        },
      });
      const options = {
        script: script("return await agent('request', { dw: { skills: ['guide'], permissions: { mode: 'read-only' } } })"),
        executors: [executor], journalDir: dir, cwd: dir,
      };
      const first = await runWorkflow(options);
      expect(executor.prompts[0]).toContain('First instruction');
      expect(executor.prompts[0]).toContain('request');
      await runWorkflow({ ...options, resumeFrom: first.runId });
      expect(executor.calls).toHaveLength(1);
      await writeFile(path, '# Second instruction');
      const resumed = await runWorkflow({ ...options, resumeFrom: first.runId });
      expect(executor.calls).toHaveLength(2);
      expect(executor.prompts[1]).toContain('Second instruction');
      expect(resumed.agents[0]?.status).toBe('ok');
      // The original script prompt and effective identity are persisted,
      // while the instruction sent solely to the agent is absent from content.
      const journal = await readFile(join(dir, first.runId, 'journal.jsonl'), 'utf8');
      const begins = journal.split('\n').filter(Boolean).map((line) => JSON.parse(line) as { content?: { prompt?: string } });
      expect(begins.filter((entry) => entry.content).map((entry) => entry.content?.prompt)).toEqual(['request', 'request']);
    });
  });

  it('puts credentials into subprocess environments and discards input values in validation diagnostics', () => {
    const key = 'fixture-test-key';
    const header = 'fixture-header';
    const provider = { id: 'fixture', baseURL: 'http://localhost:4001/v1', apiKey: key, models: ['fixture-model'] };
    const mcp = { docs: { url: 'http://localhost:4001/mcp', headers: { Authorization: header } } };
    const codex = codexProfile(provider, mcp, false, ['ambient']);
    expect(codex.env).toEqual({ DW_CODEX_PROVIDER_KEY: key, DW_CODEX_MCP_0_0: header });
    expect(codex.overrides.join(' ')).toContain('ambient');
    expect(codex.overrides.join(' ')).not.toContain(key);
    expect(codex.overrides.join(' ')).not.toContain(header);
    const opencode = openCodeProfile(provider, mcp, false);
    expect(opencode.env).toEqual({ DW_OPENCODE_PROVIDER_KEY: key, DW_OPENCODE_MCP_0_0: header });
    expect(JSON.stringify(opencode.config)).toContain('@ai-sdk/openai-compatible');
    expect(JSON.stringify(opencode.config)).not.toContain(key);
    expect(JSON.stringify(opencode.config)).not.toContain(header);
    expect(() => readHarnessConfiguration(`{${key}`)).toThrow(/^DW_HARNESS_CONFIG doit contenir du JSON valide$/);
  });

  it('redacts configured credentials in emitted activity and rejected executor calls', async () => {
    const secret = 'fixture-private-credential';
    const simulated = vi.spyOn(CodexExecutor.prototype, 'run').mockImplementation(async (_request, context) => {
      context.onActivity({ kind: 'text', text: `request used ${secret}` });
      throw new Error(`provider returned ${secret}`);
    });
    try {
      const executor = createBuiltinExecutor('codex', { version: 1, executors: { codex: { provider: { apiKey: secret } } } });
      const events: unknown[] = [];
      const result = await runWorkflow({
        script: script("return await agent('test')"),
        executors: [executor],
        onEvent: (event) => { events.push(event); },
      });
      expect(JSON.stringify(events)).not.toContain(secret);
      expect(result.agents[0]?.error?.message).toBe('provider returned [masqué]');
    } finally {
      simulated.mockRestore();
    }
  });

  it('keeps custom OpenCode profiles distinct from native transports without changing public model IDs', async () => {
    const adapter = vi.spyOn(OpenCodeExecutor.prototype, 'run').mockImplementation(async (request) => {
      expect(request.model).toMatch(/^local-dw-[0-9a-f]+\/model$/);
      expect(request.allowedModels).toEqual([request.model]);
      expect(Object.keys(request.mcpServers ?? {})).toEqual([expect.stringMatching(/^docs-dw-[0-9a-f]+$/)]);
      expect(request.permissions.tools?.allow).toEqual([expect.stringMatching(/^docs-dw-[0-9a-f]+_find$/)]);
      const model = request.model!;
      return { status: 'ok', text: 'done', model, observedModels: [model] };
    });
    try {
      const executor = createBuiltinExecutor('opencode', {
        version: 1,
        executors: { opencode: {
          provider: { id: 'local', baseURL: 'http://localhost:4001/v1', models: ['model'] },
          mcpServers: { docs: { url: 'http://localhost:4001/mcp' } },
        } },
      });
      const result = await runWorkflow({
        script: script("return await agent('test', { dw: { permissions: { tools: { allow: ['docs_find'] } } } })"),
        executors: [executor],
        permissionsConfig: { executors: { opencode: { enabled: true, models: ['local/model'], defaultModel: 'local/model' } } },
      });
      expect(result.result).toBe('done');
      expect(result.agents[0]?.harness?.model).toBe('local/model');
      await executor.close?.();
    } finally {
      adapter.mockRestore();
    }
  });

  it('validates JSON from a custom OpenCode builder without requiring a structured-output tool', async () => {
    const adapter = vi.spyOn(OpenCodeExecutor.prototype, 'run').mockImplementation(async (request) => {
      expect(request.schema).toBeUndefined();
      expect(request.prompt).toContain('JSON');
      expect(request.permissions).toEqual({ mode: 'read-only', tools: { allow: [] } });
      return { status: 'ok', text: '{"answer":"done"}' };
    });
    try {
      const executor = createBuiltinExecutor('opencode', {
        version: 1,
        executors: { opencode: { provider: { id: 'local', baseURL: 'http://localhost:4001/v1', models: ['model'] } } },
      }, { builder: true });
      const result = await runWorkflow({
        script: script("return await agent('test', { schema: { type: 'object', required: ['answer'], properties: { answer: { type: 'string' } } } })"),
        executors: [executor],
        permissionsConfig: { executors: { opencode: { enabled: true, models: ['local/model'], defaultModel: 'local/model' } } },
      });
      expect(result.result).toEqual({ answer: 'done' });
      await executor.close?.();
    } finally {
      adapter.mockRestore();
    }
  });
});
