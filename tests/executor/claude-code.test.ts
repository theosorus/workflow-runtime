import type { Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ClaudeCodeExecutor, translateClaudePermissions, type ClaudeQueryFunction } from '../../src/executor/claude-code.js';
import type { AgentActivity, AgentRequest, ExecutorContext, Usage } from '../../src/executor/types.js';
import { eventsOf, run, runFailing, withTempDir } from '../helpers.js';

/** A simulated SDK: query() records its parameters and replays messages. */
function simulatedSdk(script: (options: Options) => AsyncIterable<unknown> | unknown[]) {
  const calls: { prompt: string; options: Options }[] = [];
  let closed = 0;
  const query: ClaudeQueryFunction = ({ prompt, options }) => {
    const opts = options ?? {};
    calls.push({ prompt, options: opts });
    const source = script(opts);
    async function* generate() {
      for await (const message of source as AsyncIterable<unknown>) yield message as SDKMessage;
    }
    const iterator = generate();
    return {
      [Symbol.asyncIterator]: () => iterator,
      close: () => {
        closed++;
      },
    };
  };
  return { query, calls, closedCount: () => closed };
}

const init = (extra: Record<string, unknown> = {}) => ({ type: 'system', subtype: 'init', model: 'claude-haiku-4-5', session_id: 'sess-1', agents: ['general-purpose', 'reviewer'], ...extra });
const start = (id: string, usage: Record<string, number>, parent: string | null = null) => ({
  type: 'stream_event',
  parent_tool_use_id: parent,
  event: { type: 'message_start', message: { id, usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, ...usage } } },
});
const delta = (output: number, parent: string | null = null) => ({
  type: 'stream_event',
  parent_tool_use_id: parent,
  event: { type: 'message_delta', usage: { output_tokens: output, input_tokens: null, cache_read_input_tokens: null, cache_creation_input_tokens: null } },
});
const assistant = (id: string, content: unknown[], extra: Record<string, unknown> = {}) => ({
  type: 'assistant',
  parent_tool_use_id: null,
  message: { id, content, usage: { input_tokens: 0, output_tokens: 0 } },
  ...extra,
});
const toolResult = (id: string, text: string, isError = false) => ({
  type: 'user',
  parent_tool_use_id: null,
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text, is_error: isError }] },
});
const success = (extra: Record<string, unknown> = {}) => ({
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: 'pong',
  total_cost_usd: 0.0012,
  modelUsage: { 'claude-haiku-4-5': { inputTokens: 12, outputTokens: 7, cacheReadInputTokens: 100, cacheCreationInputTokens: 20, costUSD: 0.0012 } },
  usage: {},
  errors: [],
  ...extra,
});

function context() {
  const activity: AgentActivity[] = [];
  const usage: Usage[] = [];
  const ctx: ExecutorContext = {
    runId: 'wf_test',
    callId: 'a0',
    attempt: 1,
    path: '',
    onActivity: (a) => activity.push(a),
    onUsage: (u) => usage.push({ ...u }),
  };
  return { ctx, activity, usage };
}

function request(extra: Partial<AgentRequest> = {}): AgentRequest {
  return { prompt: 'say pong', cwd: '/tmp/work', permissions: { mode: 'write' }, label: 'ping', signal: new AbortController().signal, ...extra };
}

describe('Claude Code adapter: permissions (D6)', () => {
  it('runs write agents in acceptEdits mode with the default tools', () => {
    const plan = translateClaudePermissions({ mode: 'write' });
    expect(plan).toMatchObject({ permissionMode: 'acceptEdits', allowedTools: [], disallowedTools: [], strictMcpConfig: false, gaps: [], readOnly: false });
    expect(plan.tools).toBeUndefined();
  });

  it('gives read-only agents read-only built-ins only, and no MCP tool', () => {
    const plan = translateClaudePermissions({ mode: 'read-only' });
    expect(plan.permissionMode).toBe('default');
    expect(plan.tools).toEqual(['Read', 'Grep', 'Glob', 'WebFetch', 'WebSearch']);
    expect(plan.disallowedTools).toEqual(expect.arrayContaining(['Edit', 'Write', 'NotebookEdit', 'Bash', 'PowerShell']));
    expect(plan.strictMcpConfig).toBe(true);
    expect(plan.readOnly).toBe(false);
    expect(plan.gaps).toEqual([expect.objectContaining({ kind: 'read-only', message: expect.stringContaining('hooks') })]);
  });

  it('translates allow and deny lists, abstract or native, and reports what it cannot', () => {
    const plan = translateClaudePermissions({ mode: 'write', tools: { allow: ['read', 'Bash', 'list', 'mcp__github__get_issue'], deny: ['webfetch', 'notebook'] } });
    expect(plan.tools).toEqual(['Read', 'Bash', 'PowerShell']);
    expect(plan.allowedTools).toEqual(['Read', 'Bash', 'PowerShell', 'mcp__github__get_issue']);
    expect(plan.disallowedTools).toEqual(['WebFetch', 'NotebookEdit']);
    expect(plan.strictMcpConfig).toBe(false);
    expect(plan.gaps.map((g) => g.tools)).toEqual([['list'], ['mcp__github__get_issue']]);
  });

  it('removes MCP tools when an allow list names none', () => {
    expect(translateClaudePermissions({ mode: 'write', tools: { allow: ['read'] } }).strictMcpConfig).toBe(true);
  });

  it('does not grant write tools or unknown tools to a read-only agent', () => {
    const plan = translateClaudePermissions({ mode: 'read-only', tools: { allow: ['read', 'grep', 'bash', 'mcp__db__query'] } });
    expect(plan.tools).toEqual(['Read', 'Grep']);
    expect(plan.readOnly).toBe(false);
    expect(plan.gaps).toHaveLength(2);
    expect(plan.gaps[0]).toMatchObject({ kind: 'tool-lists', tools: ['bash', 'mcp__db__query'] });
  });

  it('lets a deny list win over an allow list', () => {
    const plan = translateClaudePermissions({ mode: 'write', tools: { allow: ['read', 'bash'], deny: ['bash'] } });
    expect(plan.tools).toEqual(['Read']);
    expect(plan.disallowedTools).toEqual(['Bash', 'PowerShell']);
  });
});

describe('Claude Code adapter: query options', () => {
  it('passes cwd, model, effort, schema, agent type and permissions to query()', async () => {
    const sdk = simulatedSdk(() => [init(), success({ structured_output: { answer: 'pong' } })]);
    const executor = new ClaudeCodeExecutor({ query: sdk.query });
    const { ctx } = context();
    const schema = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] };
    await executor.run(request({ model: 'haiku', effort: 'low', schema, agentType: 'reviewer', permissions: { mode: 'read-only' } }), ctx);
    const options = sdk.calls[0]?.options;
    expect(sdk.calls[0]?.prompt).toBe('say pong');
    expect(options).toMatchObject({
      cwd: '/tmp/work',
      model: 'haiku',
      effort: 'low',
      agent: 'reviewer',
      includePartialMessages: true,
      permissionMode: 'default',
      permissionPrompts: 'none',
      verbatimPrompts: true,
      strictMcpConfig: true,
      mcpServers: {},
      tools: ['Read', 'Grep', 'Glob', 'WebFetch', 'WebSearch'],
      outputFormat: { type: 'json_schema', schema },
      title: 'dw wf_test ping',
    });
    expect(options?.abortController).toBeInstanceOf(AbortController);
    expect(options?.env).toBeUndefined();
  });

  it('passes the configured model allowlist to the harness and recognises a reported family alias', async () => {
    const sdk = simulatedSdk(() => [init(), success()]);
    const result = await run("return agent('answer', { model: 'haiku' })", {
      executors: [new ClaudeCodeExecutor({ query: sdk.query })],
      permissionsConfig: { executors: { 'claude-code': { enabled: true, models: ['haiku'] } } },
    });
    expect(result.result).toBe('pong');
    expect(sdk.calls[0]?.options.settings).toEqual({ availableModels: ['haiku'] });
  });

  it('lets Claude Code pick its model when every model is allowed', async () => {
    const sdk = simulatedSdk(() => [init(), success()]);
    const result = await run("return agent('answer')", {
      executors: [new ClaudeCodeExecutor({ query: sdk.query })],
      permissionsConfig: { executors: { 'claude-code': { enabled: true, models: '*' } } },
    });
    expect(result.result).toBe('pong');
    expect(sdk.calls[0]?.options).not.toHaveProperty('model');
    expect(sdk.calls[0]?.options.settings).toBeUndefined();
    expect(result.agents[0]?.harness?.model).toBe('claude-haiku-4-5');
  });

  it('passes managed MCP credentials in the environment and leaves placeholders in the SDK configuration', async () => {
    const sdk = simulatedSdk(() => [init(), success()]);
    const executor = new ClaudeCodeExecutor({ query: sdk.query });
    await executor.run(request({ mcpServers: {
      docs: { url: 'http://127.0.0.1:9999/mcp', headers: { Authorization: 'Bearer fixture-secret' } },
      stdio: { command: '/bin/false', env: { SERVICE_KEY: 'fixture-secret-stdio' } },
    } }), context().ctx);
    expect(sdk.calls[0]?.options).toMatchObject({
      strictMcpConfig: true,
      mcpServers: {
        docs: { type: 'http', headers: { Authorization: '${DW_CLAUDE_MCP_0_0}' } },
        stdio: { type: 'stdio', env: { SERVICE_KEY: '${DW_CLAUDE_MCP_1_0}' } },
      },
      env: { DW_CLAUDE_MCP_0_0: 'Bearer fixture-secret', DW_CLAUDE_MCP_1_0: 'fixture-secret-stdio' },
    });
  });

  it('lays the configured environment over the runtime one, removing nothing else', async () => {
    const sdk = simulatedSdk(() => [init(), success()]);
    process.env['DW_TEST_REMOVED'] = 'x';
    try {
      const executor = new ClaudeCodeExecutor({ query: sdk.query, env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:9999', DW_TEST_REMOVED: undefined } });
      await executor.run(request(), context().ctx);
    } finally {
      delete process.env['DW_TEST_REMOVED'];
    }
    const env = sdk.calls[0]?.options.env ?? {};
    expect(env['ANTHROPIC_BASE_URL']).toBe('http://127.0.0.1:9999');
    expect(env['PATH']).toBe(process.env['PATH']);
    expect('DW_TEST_REMOVED' in env).toBe(false);
  });

  it('does not pass an integer effort and says so', async () => {
    const sdk = simulatedSdk(() => [init(), success()]);
    const { ctx, activity } = context();
    await new ClaudeCodeExecutor({ query: sdk.query }).run(request({ effort: 3 }), ctx);
    expect(sdk.calls[0]?.options.effort).toBeUndefined();
    expect(activity[0]).toMatchObject({ kind: 'notice', code: 'EFFORT_IGNORED' });
  });
});

describe('Claude Code adapter: messages', () => {
  it('returns text, structured output, model, session and the final usage', async () => {
    const sdk = simulatedSdk(() => [init(), success({ structured_output: { answer: 'pong' } })]);
    const result = await new ClaudeCodeExecutor({ query: sdk.query }).run(request(), context().ctx);
    expect(result).toEqual({
      status: 'ok',
      text: 'pong',
      structured: { answer: 'pong' },
      model: 'claude-haiku-4-5',
      observedModels: ['claude-haiku-4-5'],
      session: 'sess-1',
      usage: { input: 12, output: 7, cacheRead: 100, cacheWrite: 20, costUsd: 0.0012 },
    });
  });

  it('streams usage per API message and normalizes activity', async () => {
    const sdk = simulatedSdk(() => [
      init(),
      start('m1', { input_tokens: 10, cache_read_input_tokens: 100 }),
      delta(3),
      assistant('m1', [
        { type: 'text', text: 'Reading the file.' },
        { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'a.ts' } },
      ]),
      delta(8),
      toolResult('t1', 'export const a = 1'),
      start('m2', { input_tokens: 2 }),
      delta(4),
      assistant('m2', [{ type: 'text', text: 'pong' }]),
      success(),
    ]);
    const { ctx, activity, usage } = context();
    await new ClaudeCodeExecutor({ query: sdk.query }).run(request(), ctx);
    expect(usage.map((u) => u.output)).toEqual([0, 3, 8, 8, 12]);
    expect(usage.at(-1)).toEqual({ input: 12, output: 12, cacheRead: 100, cacheWrite: 0 });
    expect(activity).toEqual([
      { kind: 'text', text: 'Reading the file.' },
      { kind: 'tool-call', id: 't1', tool: 'Read', input: { file_path: 'a.ts' } },
      { kind: 'tool-result', id: 't1', tool: 'Read', ok: true, output: 'export const a = 1' },
      { kind: 'text', text: 'pong' },
    ]);
  });

  it('marks subagent activity with its parent tool call', async () => {
    const sdk = simulatedSdk(() => [
      init(),
      { ...assistant('s1', [{ type: 'tool_use', id: 't9', name: 'Grep', input: {} }]), parent_tool_use_id: 'task-1' },
      success(),
    ]);
    const { ctx, activity } = context();
    await new ClaudeCodeExecutor({ query: sdk.query }).run(request(), ctx);
    expect(activity).toEqual([{ kind: 'tool-call', id: 't9', tool: 'Grep', input: {}, parent: 'task-1' }]);
  });

  it('tells a provider usage limit apart, with the reset time', async () => {
    const sdk = simulatedSdk(() => [
      init(),
      { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1_900_000_000 } },
      assistant('m1', [{ type: 'text', text: 'limit' }], { error: 'rate_limit' }),
      success({ is_error: true, result: "You've hit your limit", api_error_status: 429 }),
    ]);
    const { ctx, activity } = context();
    const result = await new ClaudeCodeExecutor({ query: sdk.query }).run(request(), ctx);
    expect(result.status).toBe('error');
    expect(result.error).toEqual({ code: 'USAGE_LIMIT', message: "You've hit your limit", retryable: true, resetsAt: 1_900_000_000_000 });
    expect(activity.some((a) => a.kind === 'notice' && a.code === 'USAGE_LIMIT')).toBe(true);
  });

  it('classifies authentication, overload and structured output failures', async () => {
    const auth = simulatedSdk(() => [init(), assistant('m', [], { error: 'authentication_failed' }), success({ is_error: true, result: 'Invalid API key' })]);
    expect((await new ClaudeCodeExecutor({ query: auth.query }).run(request(), context().ctx)).error?.code).toBe('AUTH');

    const overloaded = simulatedSdk(() => [init(), success({ is_error: true, result: 'Overloaded', api_error_status: 529 })]);
    expect((await new ClaudeCodeExecutor({ query: overloaded.query }).run(request(), context().ctx)).error).toMatchObject({ code: 'PROVIDER', retryable: true });

    const structured = simulatedSdk(() => [init(), { ...success(), subtype: 'error_max_structured_output_retries', errors: ['bad output'] }]);
    expect((await new ClaudeCodeExecutor({ query: structured.query }).run(request(), context().ctx)).error).toMatchObject({ code: 'STRUCTURED_OUTPUT' });

    const turns = simulatedSdk(() => [init(), { ...success(), subtype: 'error_max_turns', errors: [] }]);
    expect((await new ClaudeCodeExecutor({ query: turns.query }).run(request(), context().ctx)).error?.code).toBe('MAX_TURNS');
  });

  it('reports a harness failure when the process ends without a result or cannot start', async () => {
    const silent = simulatedSdk(() => [init()]);
    expect((await new ClaudeCodeExecutor({ query: silent.query }).run(request(), context().ctx)).error?.code).toBe('HARNESS');

    const broken: ClaudeQueryFunction = () => {
      throw new Error('spawn claude ENOENT');
    };
    expect((await new ClaudeCodeExecutor({ query: broken }).run(request(), context().ctx)).error?.code).toBe('HARNESS');
  });

  it('refuses an agent type Claude Code does not know, and closes the query', async () => {
    const sdk = simulatedSdk(() => [init({ agents: ['general-purpose'] }), success()]);
    const result = await new ClaudeCodeExecutor({ query: sdk.query }).run(request({ agentType: 'reviewer' }), context().ctx);
    expect(result.error).toMatchObject({ code: 'CAPABILITY' });
    expect(result.error?.message).toContain('reviewer');
    expect(sdk.closedCount()).toBe(1);
  });

  it('stops on abort: aborts the query, closes it and returns ABORTED', async () => {
    const sdk = simulatedSdk((options) =>
      (async function* () {
        yield init();
        yield start('m1', { input_tokens: 5 });
        await new Promise<void>((resolve) => options.abortController?.signal.addEventListener('abort', () => resolve()));
        throw new Error('The operation was aborted');
      })(),
    );
    const controller = new AbortController();
    const { ctx } = context();
    const pending = new ClaudeCodeExecutor({ query: sdk.query }).run(request({ signal: controller.signal }), ctx);
    setTimeout(() => controller.abort(), 20);
    const result = await pending;
    expect(result.status).toBe('error');
    expect(result.error?.code).toBe('ABORTED');
    expect(result.usage?.input).toBe(5);
    expect(sdk.calls[0]?.options.abortController?.signal.aborted).toBe(true);
    expect(sdk.closedCount()).toBe(1);
  });

  it.each([
    { mode: 'graceful', expected: 'ABORTED' },
    { mode: 'signal', expected: 'STOP_UNCONFIRMED' },
  ])('checks a $mode SDK subprocess shutdown before reporting an abort', ({ mode, expected }) => withTempDir(async (dir) => {
    const executable = join(dir, 'claude-fixture.mjs');
    const marker = join(dir, 'finished');
    await writeFile(executable, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
let stopping = false;
process.on('SIGTERM', () => {
  if (stopping) return;
  stopping = true;
  setTimeout(() => {
    if (process.env.DW_CLAUDE_EXIT_MODE === 'signal') process.kill(process.pid, 'SIGKILL');
    writeFileSync(process.env.DW_CLAUDE_EXIT_MARKER, 'finished');
    process.exit(0);
  }, 350);
});
setTimeout(() => process.exit(1), 8_000);
createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'user') {
    console.log(JSON.stringify({ type: 'assistant', session_id: 'fixture', parent_tool_use_id: null, message: {
      id: 'ready', role: 'assistant', content: [{ type: 'text', text: 'ready' }], usage: { input_tokens: 0, output_tokens: 0 },
    } }));
    return;
  }
  if (msg.type !== 'control_request' || msg.request.subtype !== 'initialize') return;
  console.log(JSON.stringify({ type: 'control_response', response: {
    subtype: 'success', request_id: msg.request_id, response: {
      commands: [], agents: [], models: [], output_style: 'default', available_output_styles: [], account: {},
    },
  } }));
});
`, { mode: 0o700 });
    const abort = new AbortController();
    const executor = new ClaudeCodeExecutor({
      pathToClaudeCodeExecutable: executable, settingSources: [],
      env: { CLAUDE_CONFIG_DIR: dir, DW_CLAUDE_EXIT_MARKER: marker, DW_CLAUDE_EXIT_MODE: mode },
    });
    const { ctx } = context();
    ctx.onActivity = (event) => { if (event.kind === 'text' && event.text === 'ready') abort.abort(); };
    const result = await executor.run(request({ cwd: dir, signal: abort.signal }), ctx);
    expect(result.error?.code).toBe(expected);
    if (mode === 'graceful') expect(await readFile(marker, 'utf8')).toBe('finished');
  }));

  it('never starts a query if cancelled while loading the SDK', async () => {
    const sdk = simulatedSdk(() => [init(), success()]);
    const controller = new AbortController();
    const pending = new ClaudeCodeExecutor({ query: sdk.query }).run(request({ signal: controller.signal }), context().ctx);
    controller.abort();
    expect((await pending).error?.code).toBe('ABORTED');
    expect(sdk.calls).toHaveLength(0);
  });
});

describe('Claude Code adapter in a run', () => {
  it('validates native output and journals even tool-restricted agents as potential writers', async () => {
    const sdk = simulatedSdk((options) => {
      const structured = options.outputFormat ? { answer: 'pong' } : undefined;
      return [init(), start('m1', { input_tokens: 4 }), delta(2), success(structured ? { structured_output: structured } : {})];
    });
    const executor = new ClaudeCodeExecutor({ query: sdk.query });
    const result = await run(
      `const text = await agent('say pong', { model: 'haiku' })
       const obj = await agent('answer', { schema: { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] }, dw: { permissions: { mode: 'read-only' } } })
       return { text, obj }`,
      { executors: [executor], concurrency: 1 },
    );
    expect(result.result).toEqual({ text: 'pong', obj: { answer: 'pong' } });
    expect(result.journal.entries.map((e) => e.call.canWrite)).toEqual([true, true]);
    expect(eventsOf(result.events, 'permission.gap')).toEqual([expect.objectContaining({ gap: 'read-only' })]);
    expect(eventsOf(result.events, 'agent.usage').length).toBeGreaterThan(0);
    expect(eventsOf(result.events, 'agent.end')[0]?.harness).toEqual({
      model: 'claude-haiku-4-5', session: 'sess-1', observedModels: ['claude-haiku-4-5'],
    });
    expect(result.usage).toMatchObject({ output: 14, costUsd: 0.0024 });
  });

  it('throws in the script when Claude Code gives up on the schema', async () => {
    const sdk = simulatedSdk(() => [init(), { ...success(), subtype: 'error_max_structured_output_retries', errors: [] }]);
    const { error } = await runFailing("await agent('x', { schema: { type: 'object', properties: {} } })", {
      executors: [new ClaudeCodeExecutor({ query: sdk.query })],
    });
    expect(error.message).toContain('schema');
  });

  it('reports the tool-list gaps of a call as permission.gap events', async () => {
    const sdk = simulatedSdk(() => [init(), success()]);
    const result = await run("return await agent('x', { dw: { permissions: { mode: 'read-only', tools: { allow: ['read', 'bash'] } } } })", {
      executors: [new ClaudeCodeExecutor({ query: sdk.query })],
    });
    expect(eventsOf(result.events, 'permission.gap')).toEqual([
      expect.objectContaining({ gap: 'tool-lists', tools: ['bash'] }),
      expect.objectContaining({ gap: 'read-only' }),
    ]);
    expect(sdk.calls[0]?.options.tools).toEqual(['Read']);
  });
});
