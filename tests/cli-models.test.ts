import { writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli.js';
import type { HarnessConfiguration } from '../src/executor/profile.js';
import { withTempDir } from './helpers.js';

const claude = vi.hoisted(() => ({
  query: vi.fn(),
  supportedModels: vi.fn(),
  close: vi.fn(),
}));
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: claude.query }));

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function models(args: string[], profile?: HarnessConfiguration, signal?: AbortSignal) {
  let output = '';
  let diagnostics = '';
  const code = await main(['models', '--format', 'json', ...args], {
    stdout: (text) => { output += text; },
    stderr: (text) => { diagnostics += text; },
  }, signal, profile === undefined ? undefined : JSON.stringify(profile));
  return { code, output, diagnostics, result: JSON.parse(output) as Record<string, unknown> };
}

const configured = <T extends keyof HarnessConfiguration['executors']>(
  executor: T, profile: NonNullable<HarnessConfiguration['executors'][T]>,
): HarnessConfiguration => ({ version: 1, executors: { [executor]: profile } });

function mockResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
}

describe('dw models', () => {
  it('lists Claude SDK metadata without supplying a single user message or starting a session', async () => {
    claude.query.mockReturnValue({ supportedModels: claude.supportedModels, close: claude.close });
    claude.supportedModels.mockResolvedValue([
      { value: 'default', resolvedModel: 'claude-opus-example', displayName: 'Default' },
      { value: 'opus', resolvedModel: 'claude-opus-example', displayName: 'Opus', description: 'Long context' },
      { value: 'sonnet', displayName: 'Sonnet' },
    ]);
    const response = await models(['--executor', 'claude-code']);
    expect(response.code).toBe(0);
    expect(response.result).toEqual({ version: 1, executor: 'claude-code', models: [
      { id: 'claude-opus-example', name: 'Opus', description: 'Long context', isDefault: true },
      { id: 'sonnet', name: 'Sonnet' },
    ] });
    const invocation = claude.query.mock.calls[0]?.[0];
    expect(await invocation.prompt[Symbol.asyncIterator]().next()).toMatchObject({ done: true });
    expect(invocation.options).toMatchObject({ tools: [], persistSession: false, strictMcpConfig: true, mcpServers: {} });
    expect(claude.close).toHaveBeenCalledOnce();
  });

  it('uses the real Codex line protocol and follows the catalogue cursor without a thread', async () => {
    await withTempDir(async (dir) => {
      const fixture = `#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';
assert.deepEqual(process.argv.slice(2,5), ['app-server', '--listen', 'stdio://']);
assert.ok(process.argv.includes('model_provider="fixture-provider"'));
let initialized = false;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialized') {
    initialized = true;
    continue;
  }
  let result;
  if (method === 'initialize') result = {};
  else {
    assert.equal(method, 'model/list');
    assert.ok(initialized);
    assert.equal(params.includeHidden, false);
    if (params.cursor === undefined) {
      result = { data: [
        { id: 'display-alias', model: 'model-a', displayName: 'Modèle A', isDefault: true },
        { model: 'model-hidden', hidden: true },
      ], nextCursor: 'continued' };
    } else {
      assert.equal(params.cursor, 'continued');
      result = { data: [{ model: 'model-b', description: 'Suite' }], nextCursor: null };
    }
  }
  console.log(JSON.stringify({ id, result }));
}
`;
      await writeFile(join(dir, 'codex'), fixture, { mode: 0o700 });
      vi.stubEnv('PATH', dir + delimiter + process.env.PATH);
      const response = await models(['--executor', 'codex'], configured('codex', { provider: { id: 'fixture-provider' } }));
      expect(response.code).toBe(0);
      expect(response.result).toEqual({ version: 1, executor: 'codex', models: [
        { id: 'model-a', name: 'Modèle A', isDefault: true },
        { id: 'model-b', description: 'Suite' },
      ] });
    });
  });

  it('reads a selected OpenCode provider from the native models command', async () => {
    await withTempDir(async (dir) => {
      const fixture = `#!/usr/bin/env node
import assert from 'node:assert/strict';
assert.deepEqual(process.argv.slice(2), ['models', '--verbose']);
assert.equal(process.env.DW_OPENCODE_PROVIDER_KEY, 'fake-key');
assert.equal(JSON.parse(process.env.OPENCODE_CONFIG_CONTENT).provider.fixture.options.apiKey, '{env:DW_OPENCODE_PROVIDER_KEY}');
console.log('Warning from OpenCode');
console.log('fixture/model-a');
console.log(JSON.stringify({ name: 'Modèle A', options: { credentials: 'never-surface' } }, null, 2));
console.log('foreign/model');
console.log(JSON.stringify({ name: 'Modèle d’un autre fournisseur' }, null, 2));
console.log('fixture/subgroup/model-b');
console.log('fixture/model-a');
`;
      await writeFile(join(dir, 'opencode'), fixture, { mode: 0o700 });
      vi.stubEnv('PATH', dir + delimiter + process.env.PATH);
      const result = await models(['--executor', 'opencode'], configured('opencode', {
        provider: { id: 'fixture', name: 'Fixture', apiKey: 'fake-key' },
      }));
      expect(result.code).toBe(0);
      expect(result.result).toEqual({ version: 1, executor: 'opencode', models: [
        { id: 'fixture/model-a', name: 'Modèle A', provider: 'Fixture' },
        { id: 'fixture/subgroup/model-b', provider: 'Fixture' },
      ] });
      expect(result.output + result.diagnostics).not.toContain('fake-key');
      expect(result.output + result.diagnostics).not.toContain('never-surface');
    });
  });

  it('discovers a custom OpenCode provider before any models have been configured', async () => {
    const fetch = vi.fn().mockResolvedValue(mockResponse({ data: [{ id: 'local-test', name: 'Local test' }] }));
    vi.stubGlobal('fetch', fetch);
    const response = await models(['--executor', 'opencode'], configured('opencode', {
      provider: { id: 'ollama-fixture', name: 'Ollama local', baseURL: 'http://127.0.0.1:11434/v1/', apiKey: 'fixture-key' },
    }));
    expect(fetch).toHaveBeenCalledWith('http://127.0.0.1:11434/v1/models', expect.objectContaining({
      method: 'GET', headers: { accept: 'application/json', authorization: 'Bearer fixture-key' }, redirect: 'error',
    }));
    expect(response.result).toEqual({ version: 1, executor: 'opencode', models: [
      { id: 'ollama-fixture/local-test', name: 'Local test', provider: 'Ollama local' },
    ] });
  });

  it('authenticates an Anthropic gateway and gets later pages without redirecting credentials', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(mockResponse({ data: [{ id: 'model-a', display_name: 'A' }], has_more: true, last_id: 'opaque cursor' }))
      .mockResolvedValueOnce(mockResponse({ data: [{ id: 'model-b', display_name: 'B' }], has_more: false }));
    vi.stubGlobal('fetch', fetch);
    const response = await models(['--executor', 'claude-code'], configured('claude-code', { provider: {
      baseURL: 'https://proxy.invalid/anthropic?project=example', apiKey: 'fixture-key', apiKeyMode: 'api-key',
    } }));
    const options = expect.objectContaining({
      method: 'GET', redirect: 'error', headers: { accept: 'application/json', 'anthropic-version': '2023-06-01', 'x-api-key': 'fixture-key' },
    });
    expect(fetch).toHaveBeenNthCalledWith(1, 'https://proxy.invalid/anthropic/v1/models?project=example&limit=100', options);
    expect(fetch).toHaveBeenNthCalledWith(2, 'https://proxy.invalid/anthropic/v1/models?project=example&limit=100&after_id=opaque+cursor', options);
    expect(response.result).toEqual({ version: 1, executor: 'claude-code', models: [{ id: 'model-a', name: 'A' }, { id: 'model-b', name: 'B' }] });
  });

  it('returns actionable errors without exposing provider diagnostics or credentials', async () => {
    const profile = configured('codex', {
      provider: { baseURL: 'https://gateway.invalid/v1', apiKey: 'sensitive-fixture' },
    });
    const fetch = vi.fn()
      .mockResolvedValueOnce(mockResponse({ secret: 'sensitive-fixture' }, 401))
      .mockResolvedValueOnce(mockResponse({ secret: 'sensitive-fixture' }, 404))
      .mockResolvedValueOnce(mockResponse({ invalid: 'sensitive-fixture' }))
      .mockResolvedValueOnce(mockResponse({ data: [
        { id: 'echo-sensitive-fixture' },
        { id: 'safe-model', name: 'echo sensitive-fixture' },
      ] }));
    vi.stubGlobal('fetch', fetch);
    const unauthorized = await models(['--executor', 'codex'], profile);
    const unsupported = await models(['--executor', 'codex'], profile);
    const malformed = await models(['--executor', 'codex'], profile);
    const success = await models(['--executor', 'codex'], profile);
    expect(unauthorized.code).toBe(1);
    expect(unauthorized.result).toMatchObject({ version: 1, error: { code: 'NOT_AUTHORIZED' } });
    expect(unsupported.result).toMatchObject({ version: 1, error: { code: 'CAPABILITY', message: expect.stringContaining('n’expose pas de catalogue') } });
    expect(malformed.result).toMatchObject({ version: 1, error: { code: 'CAPABILITY', message: expect.stringContaining('illisible') } });
    expect(success.result).toMatchObject({ models: [{ id: 'safe-model', name: 'echo [masqué]' }] });
    [unauthorized, unsupported, malformed, success].forEach(({ output, diagnostics }) => {
      expect(output + diagnostics).not.toContain('sensitive-fixture');
    });
  });

  it('rejects invalid executor selections and honors a deadline or interruption', async () => {
    const profile = configured('codex', { provider: { baseURL: 'https://gateway.invalid/v1' } });
    vi.stubGlobal('fetch', vi.fn((_url, options: RequestInit) => new Promise((_, reject) => {
      const signal = options.signal!;
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    })));
    expect((await models([])).result).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
    expect((await models(['--executor', 'fake'])).result).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
    expect((await models(['--executor', 'codex', '--executor', 'opencode'])).result).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
    const deadline = await models(['--executor', 'codex', '--timeout-ms', '25'], profile);
    expect(deadline.code).toBe(1);
    expect(deadline.result).toMatchObject({ error: { code: 'RUN_TIMEOUT' } });
    const cancelled = await models(['--executor', 'codex'], profile, AbortSignal.abort(130));
    expect(cancelled.code).toBe(130);
    expect(cancelled.result).toMatchObject({ error: { code: 'ABORTED' } });
  });
});
