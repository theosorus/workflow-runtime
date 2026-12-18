import { realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CodexExecutor } from '../../src/index.js';
import { runWorkflow } from '../../src/run.js';
import type { AgentRequest, ExecutorContext } from '../../src/executor/types.js';
import { script, withTempDir } from '../helpers.js';

// A process fixture exercises the JSONL transport as well as the executor.
const APP_SERVER = String.raw`#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';

const emit = (event) => console.log(JSON.stringify(event));
const notify = (method, params) => emit({ method, params: { threadId: 'thread', turnId: 'turn', ...params } });
const completed = (status, error) => notify('turn/completed', { turn: { id: 'turn', status, error } });
const answer = (text, phase) => notify('item/completed', { item: { type: 'agentMessage', id: phase, phase, text } });

assert.deepEqual(process.argv.slice(2, 5), ['app-server', '--listen', 'stdio://']);
let initialized = false;
let prompt;
let delegationChecked = false;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  if (id === 'approval') {
    assert.deepEqual(result, { decision: 'decline' });
    notify('item/completed', { item: { type: 'commandExecution', id: 'command', command: 'pwd', status: 'completed', exitCode: 0, aggregatedOutput: process.cwd() } });
    answer('Still working', 'commentary');
    let output = prompt.includes('Your final answer') ? '{"answer":"pong"}' : 'pong';
    if (prompt.startsWith('deep schema')) {
      let nested = 'pong';
      for (let depth = 0; depth < 12; depth++) nested = { x: nested };
      output = JSON.stringify(nested);
    }
    answer(output, 'final_answer');
    completed('completed');
    continue;
  }
  if (method === 'initialize') emit({ id, result: {} });
  if (method === 'initialized') initialized = true;
  if (method === 'config/read') {
    const disabled = process.argv.some((value) => value.includes('"ambient" = { "enabled" = false }'));
    emit({ id, result: { config: { mcp_servers: { ambient: { enabled: !disabled } } } } });
  }
  if (method === 'thread/start') {
    assert.ok(initialized);
    assert.equal(params.cwd, process.cwd());
    assert.equal(params.approvalPolicy, 'never');
    if (params.model) assert.deepEqual(process.argv.slice(5), ['--disable', 'multi_agent']);
    if (process.env.DW_CODEX_FIXTURE_MANAGED_MCP === '1') {
      assert.ok(process.argv.some((value) => value.includes('"ambient" = { "enabled" = false }')));
    }
    emit({ id, result: { thread: { id: 'thread' }, model: params.model ?? 'codex-test', approvalPolicy: 'never', sandbox: { type: params.sandbox === 'read-only' ? 'readOnly' : 'workspaceWrite' } } });
  }
  if (method === 'experimentalFeature/list') {
    assert.equal(params.threadId, 'thread');
    assert.deepEqual(process.argv.slice(5), ['--disable', 'multi_agent']);
    delegationChecked = true;
    emit({ id, result: { data: [{ name: 'multi_agent', enabled: process.env.DW_CODEX_FIXTURE_DELEGATION === 'enabled' }] } });
  }
  if (method === 'turn/start') {
    assert.equal(params.threadId, 'thread');
    assert.deepEqual(params.input[0].text_elements, []);
    prompt = params.input[0].text;
    if (prompt === 'budget guard') assert.ok(delegationChecked);
    if (prompt.includes('Your final answer')) assert.equal(params.effort, 'high');
    if (prompt.startsWith('strict')) assert.equal(params.outputSchema.additionalProperties, false);
    else if (!prompt.startsWith('provider rejects')) assert.equal(params.outputSchema, undefined);
    emit({ id, result: { turn: { id: 'turn', status: 'inProgress' } } });
    if (prompt.startsWith('provider rejects') && params.outputSchema) {
      completed('failed', { message: "Invalid schema for response_format 'codex_output_schema'", codexErrorInfo: 'badRequest' });
      continue;
    }
    notify('item/started', { item: { type: 'commandExecution', id: 'command', command: 'pwd', status: 'inProgress' } });
    notify('thread/tokenUsage/updated', { tokenUsage: { total: { inputTokens: 21, outputTokens: 8, cachedInputTokens: 3, cacheWriteInputTokens: 2, reasoningOutputTokens: 5 } } });
    if (prompt === 'interrupt') continue;
    if (prompt === 'disconnect') {
      process.stdin.destroy();
      break;
    }
    if (prompt === 'reroute') {
      notify('model/rerouted', { toModel: 'other-model' });
      continue;
    }
    if (prompt === 'limited') {
      completed('failed', { message: 'try later', codexErrorInfo: 'usageLimitExceeded' });
      continue;
    }
    if (prompt === 'delegate') {
      assert.deepEqual(process.argv.slice(5), []);
      notify('item/started', { item: { type: 'collabAgentToolCall', id: 'delegate', tool: 'spawnAgent', receiverThreadIds: ['child'] } });
    }
    emit({ id: 'approval', method: 'item/fileChange/requestApproval', params: {} });
  }
  if (method === 'turn/interrupt') {
    assert.deepEqual(params, { threadId: 'thread', turnId: 'turn' });
    emit({ id, result: {} });
    completed('interrupted');
  }
}
`;

async function withCodex<T>(run: (executor: CodexExecutor, cwd: string) => Promise<T>, env?: NodeJS.ProcessEnv): Promise<T> {
  return withTempDir(async (dir) => {
    const cwd = await realpath(dir);
    const executable = join(cwd, 'codex.mjs');
    await writeFile(executable, APP_SERVER, { mode: 0o700 });
    return run(new CodexExecutor({ executable, ...(env === undefined ? {} : { env }) }), cwd);
  });
}

function request(cwd: string, prompt: string, extra: Partial<AgentRequest> = {}): AgentRequest {
  return { cwd, prompt, label: prompt, permissions: { mode: 'write' }, signal: new AbortController().signal, ...extra };
}

function context(onUsage: ExecutorContext['onUsage'] = () => undefined): ExecutorContext {
  return { runId: 'test', callId: 'a0', attempt: 1, path: '', onUsage, onActivity: () => undefined };
}

describe('Codex adapter', () => {
  it('checks inherited MCP servers and disables them before opening a managed thread', () => withCodex(async (executor, cwd) => {
    const result = await executor.run(request(cwd, 'managed MCP', { mcpServers: {} }), context());
    expect(result.status).toBe('ok');
  }, { DW_CODEX_FIXTURE_MANAGED_MCP: '1' }));

  it('runs a structured workflow over App Server and reports usage, activity and permission gaps', () => withCodex(async (executor, cwd) => {
    const types: string[] = [];
    const result = await runWorkflow({
      script: script(`return await agent('ping', {
        effort: 'high',
        schema: { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] },
        dw: { executor: 'codex', permissions: { mode: 'read-only', tools: { allow: ['read'] } } },
      })`),
      cwd, executors: [executor],
      permissionsConfig: { executors: { codex: { enabled: true, models: ['codex-test'], defaultModel: 'codex-test' } } },
      onEvent: (event) => { types.push(event.type); },
    });
    expect(result.result).toEqual({ answer: 'pong' });
    expect(result.usage).toEqual({ input: 18, output: 8, cacheRead: 3, cacheWrite: 2 });
    expect(result.agents[0]?.harness).toMatchObject({ model: 'codex-test', session: 'thread' });
    expect(types.filter((kind) => kind === 'permission.gap')).toHaveLength(2);
    expect(types.filter((kind) => kind === 'agent.activity')).toHaveLength(4);
    expect(types.indexOf('agent.usage')).toBeGreaterThan(types.indexOf('agent.start'));
    expect(types.indexOf('agent.end')).toBeGreaterThan(types.indexOf('agent.usage'));
  }));

  it('lets Codex pick its model when every model is allowed', () => withCodex(async (executor, cwd) => {
    const result = await runWorkflow({
      script: script("return await agent('ping')"), cwd, executors: [executor],
      permissionsConfig: { executors: { codex: { enabled: true, models: '*' } } },
    });
    // The fixture answers with its own model only when the request names none.
    expect(result.agents[0]?.harness).toMatchObject({ model: 'codex-test' });
    expect(result.agents[0]).not.toHaveProperty('model');
  }));

  it('interrupts a running turn and keeps the usage already reported', () => withCodex(async (executor, cwd) => {
    const abort = new AbortController();
    const result = await executor.run(request(cwd, 'interrupt', { signal: abort.signal }), context(() => abort.abort()));
    expect(result).toMatchObject({ status: 'error', error: { code: 'ABORTED' }, usage: { output: 8 } });
  }));

  it('disables delegation for a budgeted run with unrestricted models', () => withCodex(async (executor, cwd) => {
    const result = await runWorkflow({ script: script("return await agent('budget guard')"), cwd, executors: [executor], budget: 10 });
    expect(result.result).toBe('pong');
    expect(result.usage.output).toBe(8);
  }));

  it('refuses to start a budgeted turn if Codex still enables delegation', () => withCodex(async (executor, cwd) => {
    const result = await executor.run(request(cwd, 'budget guard', { budget: 10 }), context());
    expect(result.error).toMatchObject({ code: 'CAPABILITY', message: expect.stringContaining('delegation') });
    expect(result.usage).toBeUndefined();
  }, { DW_CODEX_FIXTURE_DELEGATION: 'enabled' }));

  it('signals incomplete accounting when an unrestricted run delegates', () => withCodex(async (executor, cwd) => {
    const activities: unknown[] = [];
    const result = await executor.run(request(cwd, 'delegate'), { ...context(), onActivity: (event) => activities.push(event) });
    expect(result.status).toBe('ok');
    expect(activities).toContainEqual(expect.objectContaining({ code: 'USAGE_INCOMPLETE' }));
  }));

  it('passes closed schemas to Codex without changing their semantics', () => withCodex(async (executor, cwd) => {
    const result = await runWorkflow({
      script: script(`return await agent('strict schema', {
        effort: 'high', schema: {
          type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'], additionalProperties: false,
        },
      })`), cwd, executors: [executor],
    });
    expect(result.result).toEqual({ answer: 'pong' });
  }));

  it('retries rejected native formats with local schema validation', () => withCodex(async (executor, cwd) => {
    const result = await runWorkflow({
      script: script(`return await agent('provider rejects', { effort: 'high', schema: {
        type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'], additionalProperties: false,
      } })`), cwd, executors: [executor],
    });
    expect(result.result).toEqual({ answer: 'pong' });
    expect(result.agents[0]?.attempts).toBe(2);
    expect(result.usage.output).toBe(8);
  }));

  it('keeps deeply nested closed schemas on local validation from the first attempt', () => withCodex(async (executor, cwd) => {
    let schema: Record<string, unknown> = { type: 'string' };
    let answer: unknown = 'pong';
    for (let depth = 0; depth < 12; depth++) {
      schema = { type: 'object', properties: { x: schema }, required: ['x'], additionalProperties: false };
      answer = { x: answer };
    }
    const result = await runWorkflow({
      script: script("return await agent('deep schema', { effort: 'high', schema: args })"),
      args: schema, cwd, executors: [executor],
    });
    expect(result.result).toEqual(answer);
    expect(result.agents[0]?.attempts).toBe(1);
  }));

  it('marks a disconnected turn as unconfirmed', () => withCodex(async (executor, cwd) => {
    const result = await executor.run(request(cwd, 'disconnect'), context());
    expect(result).toMatchObject({ status: 'error', error: { code: 'STOP_UNCONFIRMED' }, usage: { output: 8 } });
  }));

  it('interrupts a reroute to a model outside the configured policy', () => withCodex(async (executor, cwd) => {
    const result = await executor.run(request(cwd, 'reroute', { model: 'codex-test', allowedModels: ['codex-test'] }), context());
    expect(result).toMatchObject({ status: 'error', error: { code: 'CAPABILITY' }, observedModels: ['codex-test', 'other-model'] });
  }));

  it('normalizes a provider usage limit from the terminal event', () => withCodex(async (executor, cwd) => {
    const result = await executor.run(request(cwd, 'limited'), context());
    expect(result).toMatchObject({ status: 'error', error: { code: 'USAGE_LIMIT', retryable: true, message: 'try later' } });
  }));
});
