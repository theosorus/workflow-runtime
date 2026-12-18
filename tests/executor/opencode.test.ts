import { describe, expect, it } from 'vitest';
import {
  OpenCodeExecutor,
  openCodeApprovalTools,
  openCodeError,
  openCodeSessionRules,
  parseOpenCodeModel,
  translateOpenCodePermissions,
} from '../../src/executor/opencode.js';
import type { AgentActivity, AgentRequest, ExecutorContext, Usage } from '../../src/executor/types.js';
import { eventsOf, run, runFailing } from '../helpers.js';
import { DEFAULT_AGENTS, FakeOpenCode, Turn } from './opencode-fake.js';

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

function setup(configure: (fake: FakeOpenCode) => void = () => undefined) {
  const fake = new FakeOpenCode();
  configure(fake);
  const executor = new OpenCodeExecutor({ connect: async () => fake.connection(), pollMs: 5 });
  return { fake, executor };
}

describe('OpenCode adapter: permissions (D6)', () => {
  it('keeps the agent rules for write agents and removes the tools that wait for a person', () => {
    const plan = translateOpenCodePermissions({ mode: 'write' });
    expect(plan).toMatchObject({ restrictive: false, grant: [], deny: [], gaps: [], readOnly: false });
    const noHuman = [
      { permission: 'question', pattern: '*', action: 'deny' },
      { permission: 'plan_enter', pattern: '*', action: 'deny' },
      { permission: 'plan_exit', pattern: '*', action: 'deny' },
    ];
    expect(openCodeSessionRules(plan, [{ permission: '*', pattern: '*', action: 'allow' }])).toEqual(noHuman);
    // A refused approval would end the turn without an answer: it is denied up front instead.
    expect(openCodeSessionRules(plan, DEFAULT_AGENTS[0]?.permission ?? [])).toEqual([
      { permission: '*', pattern: '*', action: 'allow' },
      { permission: 'external_directory', pattern: '*', action: 'deny' },
      { permission: 'question', pattern: '*', action: 'allow' },
      { permission: 'read', pattern: '*', action: 'allow' },
      { permission: 'read', pattern: '*.env', action: 'deny' },
      ...noHuman,
    ]);
  });

  it('names the tools lost because the agent submits them to an approval', () => {
    const rules = [
      { permission: '*', pattern: '*', action: 'allow' as const },
      { permission: 'external_directory', pattern: '*', action: 'ask' as const },
      { permission: 'bash', pattern: '*', action: 'ask' as const },
      { permission: 'webfetch', pattern: '*', action: 'ask' as const },
      { permission: 'edit', pattern: '*', action: 'ask' as const },
      { permission: 'edit', pattern: '*', action: 'allow' as const },
    ];
    expect(openCodeApprovalTools(translateOpenCodePermissions({ mode: 'write' }), rules)).toEqual(['bash', 'webfetch']);
    expect(openCodeApprovalTools(translateOpenCodePermissions({ mode: 'read-only' }), rules)).toEqual(['webfetch']);
    expect(openCodeApprovalTools(translateOpenCodePermissions({ mode: 'write' }), DEFAULT_AGENTS[0]?.permission ?? [])).toEqual([]);
  });

  it('denies everything but the read-only tools, and keeps the finer rules of the agent', () => {
    const plan = translateOpenCodePermissions({ mode: 'read-only' });
    expect(plan.readOnly).toBe(true);
    expect(plan.grant).toEqual(['read', 'grep', 'glob', 'list', 'webfetch', 'websearch']);
    const rules = openCodeSessionRules(plan, DEFAULT_AGENTS[0]?.permission ?? []);
    expect(rules.slice(3, 11)).toEqual([
      { permission: '*', pattern: '*', action: 'deny' },
      // OpenCode's structured output tool must survive the '*' deny.
      { permission: 'StructuredOutput', pattern: '*', action: 'allow' },
      { permission: 'read', pattern: '*', action: 'allow' },
      { permission: 'grep', pattern: '*', action: 'allow' },
      { permission: 'glob', pattern: '*', action: 'allow' },
      { permission: 'list', pattern: '*', action: 'allow' },
      { permission: 'webfetch', pattern: '*', action: 'allow' },
      { permission: 'websearch', pattern: '*', action: 'allow' },
    ]);
    // The agent's external_directory and .env rules come back after the grants.
    expect(rules.slice(11)).toEqual([
      { permission: 'external_directory', pattern: '*', action: 'deny' },
      { permission: 'read', pattern: '*', action: 'allow' },
      { permission: 'read', pattern: '*.env', action: 'deny' },
    ]);
  });

  it('never grants a tool the agent itself disables', () => {
    const plan = translateOpenCodePermissions({ mode: 'read-only' });
    const rules = openCodeSessionRules(plan, DEFAULT_AGENTS[1]?.permission ?? []);
    const allowed = rules.filter((r) => r.action === 'allow' && r.pattern === '*').map((r) => r.permission);
    expect(allowed).toEqual(['StructuredOutput', 'read', 'grep', 'grep', 'read']);
  });

  it('keeps a scoped native restriction with a wildcard permission name', () => {
    const plan = translateOpenCodePermissions({ mode: 'read-only', tools: { allow: ['read'] } });
    const rules = openCodeSessionRules(plan, [{ permission: 're*', pattern: 'notes/*', action: 'deny' }]);
    expect(rules.at(-1)).toEqual({ permission: 'read', pattern: 'notes/*', action: 'deny' });
  });

  it('translates allow and deny lists and reports what it cannot apply exactly', () => {
    const write = translateOpenCodePermissions({ mode: 'write', tools: { allow: ['Read', 'Write', 'github_create_issue', 'notebook'], deny: ['edit'] } });
    expect(write.restrictive).toBe(true);
    expect(write.grant).toEqual(['read', 'github_create_issue']);
    expect(write.deny).toEqual(['edit']);
    // 'Write' would widen to edit and apply_patch, but the deny of 'edit' wins: only the deny is inexact.
    expect(write.gaps.map((g) => g.tools)).toEqual([['notebook'], ['edit']]);
    const widened = translateOpenCodePermissions({ mode: 'write', tools: { allow: ['write'] } });
    expect(widened.grant).toEqual(['edit']);
    expect(widened.gaps).toEqual([expect.objectContaining({ kind: 'tool-lists', tools: ['write'] })]);

    const readOnly = translateOpenCodePermissions({ mode: 'read-only', tools: { allow: ['read', 'bash', 'github_get'] } });
    expect(readOnly.grant).toEqual(['read']);
    expect(readOnly.gaps[0]).toMatchObject({ kind: 'tool-lists', tools: ['bash', 'github_get'] });
  });

  it('parses provider/model names', () => {
    expect(parseOpenCodeModel('deepseek/deepseek-flash')).toEqual({ providerID: 'deepseek', modelID: 'deepseek-flash' });
    expect(parseOpenCodeModel('openrouter/anthropic/claude')).toEqual({ providerID: 'openrouter', modelID: 'anthropic/claude' });
    expect(parseOpenCodeModel('haiku')).toBeUndefined();
    expect(parseOpenCodeModel('/x')).toBeUndefined();
  });
});

describe('OpenCode adapter: one agent', () => {
  it('creates a session in the cwd, prompts it and returns text, usage, model and session', async () => {
    const { fake, executor } = setup();
    const { ctx, usage } = context();
    const result = await executor.run(request(), ctx);
    expect(result).toEqual({
      status: 'ok',
      text: 'pong',
      session: 'ses_0001',
      model: 'deepseek/deepseek-flash',
      observedModels: ['deepseek/deepseek-flash'],
      usage: { input: 10, output: 7, cacheRead: 1, cacheWrite: 0, costUsd: 0.001 },
    });
    const session = fake.sessions.get('ses_0001');
    expect(session).toMatchObject({ directory: '/tmp/work', title: 'dw wf_test ping' });
    expect(fake.prompts[0]).toEqual({ sessionID: 'ses_0001', directory: '/tmp/work', text: 'say pong', agent: 'build' });
    expect(usage.at(-1)).toEqual({ input: 10, output: 7, cacheRead: 1, cacheWrite: 0, costUsd: 0.001 });
    await executor.close();
    expect(fake.closed).toBe(true);
  });

  it('lets OpenCode pick its model when every model is allowed', async () => {
    const { fake, executor } = setup();
    try {
      const result = await run("return agent('say pong')", {
        executors: [executor], permissionsConfig: { executors: { opencode: { enabled: true, models: '*' } } },
      });
      expect(result.result).toBe('pong');
      expect(fake.prompts[0]).not.toHaveProperty('model');
      expect(result.agents[0]?.harness?.model).toBe('deepseek/deepseek-flash');
    } finally {
      await executor.close();
    }
  });

  it('blocks delegation when the runtime provided a model allowlist', async () => {
    const { fake, executor } = setup();
    try {
      const result = await executor.run(request({
        model: 'deepseek/deepseek-flash', allowedModels: ['deepseek/deepseek-flash'],
      }), context().ctx);
      expect(result.status).toBe('ok');
      expect(fake.sessions.get('ses_0001')?.permission.at(-1)).toEqual({
        permission: 'task', pattern: '*', action: 'deny',
      });
    } finally {
      await executor.close();
    }
  });

  it('reports tool calls, tool results and text as activity', async () => {
    const { executor } = setup((fake) => {
      fake.behavior = (turn) => {
        turn.busy();
        turn.assistant({ tools: [{ callID: 'c1', tool: 'read', input: { filePath: 'a.ts' }, output: 'content' }, { callID: 'c2', tool: 'bash', input: { command: 'x' }, error: 'denied' }] });
        turn.assistant({ text: 'done' });
        turn.idle();
      };
    });
    const { ctx, activity } = context();
    const result = await executor.run(request(), ctx);
    expect(result.text).toBe('done');
    expect(activity).toEqual([
      { kind: 'tool-call', id: 'c1', tool: 'read', input: { filePath: 'a.ts' } },
      { kind: 'tool-result', id: 'c1', tool: 'read', ok: true, output: 'content' },
      { kind: 'tool-call', id: 'c2', tool: 'bash', input: { command: 'x' } },
      { kind: 'tool-result', id: 'c2', tool: 'bash', ok: false, output: 'denied' },
      { kind: 'text', text: 'done' },
    ]);
  });

  it('returns native structured output when OpenCode finishes with a tool call', async () => {
    const { fake, executor } = setup((fake) => {
      fake.behavior = (turn) => {
        turn.busy();
        turn.assistant({ structured: { answer: 'pong' }, finish: 'tool-calls' });
        turn.idle();
      };
    });
    const schema = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] };
    const result = await executor.run(request({ schema }), context().ctx);
    expect(result.structured).toEqual({ answer: 'pong' });
    expect(fake.prompts[0]?.format).toEqual({ type: 'json_schema', schema, retryCount: 4 });
    expect(fake.pageReads.length).toBeGreaterThan(0);
  });

  it('recovers the final structured answer and usage after losing the last assistant event', async () => {
    const { executor } = setup((fake) => {
      fake.behavior = (turn) => {
        turn.assistant({ text: 'working', tokens: { output: 5 } });
        fake.streamEvents = false;
        turn.assistant({ structured: { answer: 'pong' }, tokens: { output: 12 } });
        turn.idle();
      };
    });
    const result = await executor.run(request({ schema: { type: 'object' } }), context().ctx);
    expect(result).toMatchObject({ status: 'ok', structured: { answer: 'pong' }, usage: { output: 17 } });
  });

  it('fails explicitly when the latest persisted message cannot be read', async () => {
    const { executor } = setup((fake) => {
      fake.messagePage = async () => { throw new Error('cannot read newest message page'); };
      fake.behavior = (turn) => {
        turn.assistant({ text: 'working', tokens: { output: 5 } });
        fake.streamEvents = false;
        turn.assistant({ structured: { answer: 'pong' } });
        turn.idle();
      };
    });
    const result = await executor.run(request({ schema: { type: 'object', properties: {} } }), context().ctx);
    expect(result.error).toMatchObject({ code: 'HARNESS' });
    expect(result.error?.message).toContain('cannot read newest message page');
  });

  it('passes a provider/model and maps effort to a variant of that model', async () => {
    const { fake, executor } = setup();
    const { ctx, activity } = context();
    await executor.run(request({ model: 'deepseek/deepseek-flash', effort: 'high' }), ctx);
    expect(fake.prompts[0]).toMatchObject({ model: { providerID: 'deepseek', modelID: 'deepseek-flash' }, variant: 'high' });
    await executor.run(request({ model: 'deepseek/deepseek-flash', effort: 'xhigh' }), ctx);
    expect(fake.prompts[1]?.variant).toBeUndefined();
    await executor.run(request({ effort: 'high' }), ctx);
    expect(fake.prompts[2]?.variant).toBeUndefined();
    expect(activity.filter((a) => a.kind === 'notice').map((a) => (a.kind === 'notice' ? a.code : ''))).toEqual(['EFFORT_IGNORED', 'EFFORT_IGNORED']);
  });

  it('uses the agent type as the OpenCode agent, and refuses an unknown one', async () => {
    const { fake, executor } = setup();
    await executor.run(request({ agentType: 'explore' }), context().ctx);
    expect(fake.prompts[0]?.agent).toBe('explore');
    const missing = await executor.run(request({ agentType: 'nope' }), context().ctx);
    expect(missing.error).toMatchObject({ code: 'CAPABILITY' });
  });

  it('completes from polling when the event stream says nothing', async () => {
    const { executor } = setup((fake) => {
      fake.streamEvents = false;
    });
    const result = await executor.run(request(), context().ctx);
    expect(result).toMatchObject({ status: 'ok', text: 'pong' });
  });

  it('refuses permission requests and questions of its sessions', async () => {
    const { fake, executor } = setup((fake) => {
      fake.behavior = (turn) => {
        turn.busy();
        turn.emit({ type: 'permission.asked', properties: { id: 'per_1', sessionID: turn.session.id, permission: 'external_directory', patterns: ['/etc/*'], metadata: {}, always: [] } });
        turn.emit({ type: 'question.asked', properties: { id: 'que_1', sessionID: turn.session.id, questions: [] } });
        turn.assistant({ text: 'ok' });
        turn.idle();
      };
    });
    const { ctx, activity } = context();
    await executor.run(request(), ctx);
    expect(fake.rejectedPermissions).toEqual([expect.objectContaining({ requestID: 'per_1', v2: false, directory: '/tmp/work' })]);
    expect(fake.rejectedQuestions).toEqual(['que_1']);
    expect(activity.filter((a) => a.kind === 'notice').map((a) => (a.kind === 'notice' ? a.code : ''))).toEqual(['PERMISSION_REJECTED', 'QUESTION_REJECTED']);
  });

  it('counts the tokens of subagent sessions', async () => {
    const { executor } = setup((fake) => {
      fake.behavior = (turn) => {
        turn.busy();
        const child = turn.child();
        child.messages.push({
          info: { id: 'msg_child', sessionID: child.id, role: 'assistant', time: { created: 1, completed: 2 }, tokens: { input: 100, output: 50, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0.01 } as never,
          parts: [],
        });
        turn.assistant({ text: 'pong', tokens: { input: 1, output: 1 }, cost: 0.001 });
        turn.idle();
      };
    });
    const result = await executor.run(request(), context().ctx);
    expect(result.usage).toEqual({ input: 101, output: 51, cacheRead: 0, cacheWrite: 0, costUsd: 0.011 });
  });

  it('aborts the session on abort and returns ABORTED', async () => {
    const { fake, executor } = setup((fake) => {
      fake.behavior = async (turn) => {
        turn.busy();
        await turn.abortRequested();
        turn.assistant({ error: { name: 'MessageAbortedError', data: { message: 'aborted' } }, tokens: { input: 3 } });
        turn.idle();
      };
    });
    try {
      const controller = new AbortController();
      const pending = executor.run(request({ signal: controller.signal }), context().ctx);
      setTimeout(() => controller.abort(), 30);
      const result = await pending;
      expect(result.error?.code).toBe('ABORTED');
      expect(result.usage?.input).toBe(3);
      expect(fake.aborts).toEqual(['ses_0001']);
    } finally {
      await executor.close();
    }
  });

  it('sends the session abort while a status query is still waiting', async () => {
    let entered!: (signal: AbortSignal) => void;
    const waiting = new Promise<AbortSignal>((resolve) => { entered = resolve; });
    const { fake, executor } = setup((server) => {
      const status = server.status.bind(server);
      let first = true;
      server.behavior = async (turn) => {
        turn.busy();
        await turn.abortRequested();
        turn.idle();
      };
      server.status = async (input, signal) => {
        if (!first || !signal) return status(input);
        first = false;
        entered(signal);
        return new Promise(() => {});
      };
    });
    const controller = new AbortController();
    try {
      const running = executor.run(request({ signal: controller.signal }), context().ctx);
      const pendingStatus = await waiting;
      controller.abort();
      expect((await running).error?.code).toBe('ABORTED');
      expect(pendingStatus.aborted).toBe(true);
      expect(fake.aborts).toEqual(['ses_0001']);
    } finally {
      controller.abort();
      await executor.close();
    }
  });

  it('reports an unconfirmed stop when a session never confirms that it is idle', async () => {
    const fake = new FakeOpenCode();
    let start!: () => void;
    const started = new Promise<void>((resolve) => { start = resolve; });
    fake.behavior = (turn) => { turn.busy(); start(); };
    const executor = new OpenCodeExecutor({
      connect: async () => fake.connection(), pollMs: 5, requestTimeoutMs: 100, stopTimeoutMs: 25,
    });
    const controller = new AbortController();
    try {
      const running = executor.run(request({ signal: controller.signal }), context().ctx);
      await started;
      controller.abort();
      expect(await running).toMatchObject({ error: { code: 'STOP_UNCONFIRMED' }, session: 'ses_0001' });
      expect(fake.aborts).toEqual(['ses_0001']);
    } finally {
      controller.abort();
      await executor.close();
    }
  });

  it('reports a lost submission acknowledgement even if the abort endpoint responds', async () => {
    const controller = new AbortController();
    const { fake, executor } = setup((server) => {
      server.promptAsync = async () => {
        controller.abort();
        return new Promise(() => {});
      };
    });
    try {
      expect(await executor.run(request({ signal: controller.signal }), context().ctx)).toMatchObject({
        error: { code: 'STOP_UNCONFIRMED' }, session: 'ses_0001',
      });
      expect(fake.aborts).toEqual(['ses_0001']);
    } finally {
      await executor.close();
    }
  });

  it('does not double-count streamed child usage when the root is cancelled before answering', async () => {
    const controller = new AbortController();
    const { executor } = setup((fake) => {
      fake.behavior = async (turn) => {
        turn.busy();
        new Turn(fake, turn.child(), turn.input).assistant({ tokens: { output: 8 } });
        await turn.abortRequested();
        turn.idle();
      };
    });
    try {
      const { ctx } = context();
      const result = await executor.run(request({ signal: controller.signal }), { ...ctx, onUsage: () => controller.abort() });
      expect(result.error?.code).toBe('ABORTED');
      expect(result.usage?.output).toBe(8);
    } finally {
      controller.abort();
      await executor.close();
    }
  });

  it('preserves observed child usage when final session messages cannot be read', async () => {
    const { executor } = setup((fake) => {
      const messages = fake.messages.bind(fake);
      const messagePage = fake.messagePage.bind(fake);
      fake.messages = async (input) => {
        if (fake.sessions.get(input.sessionID)?.parentID) throw new Error('temporarily unavailable');
        return messages(input);
      };
      fake.messagePage = async (input) => {
        if (fake.sessions.get(input.sessionID)?.parentID) throw new Error('temporarily unavailable');
        return messagePage(input);
      };
      fake.behavior = (turn) => {
        new Turn(fake, turn.child(), turn.input).assistant({ tokens: { output: 8 } });
        turn.assistant({ text: 'pong', tokens: { output: 2 } });
        turn.idle();
      };
    });
    try {
      const { ctx, activity } = context();
      const result = await executor.run(request(), ctx);
      expect(result.status).toBe('ok');
      expect(result.usage?.output).toBe(10);
      expect(activity).toContainEqual(expect.objectContaining({ code: 'USAGE_INCOMPLETE' }));
    } finally {
      await executor.close();
    }
  });

  it('waits for a child session after the root returns', async () => {
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let rootAnswered!: () => void;
    const answered = new Promise<void>((resolve) => { rootAnswered = resolve; });
    const { executor } = setup((fake) => {
      fake.behavior = async (turn) => {
        const child = new Turn(fake, turn.child(), turn.input);
        child.busy();
        turn.assistant({ text: 'root answer', tokens: { output: 2 } });
        turn.idle();
        rootAnswered();
        await released;
        child.assistant({ tokens: { output: 8 } });
        child.idle();
      };
    });
    try {
      let finished = false;
      const running = executor.run(request(), context().ctx).then((result) => {
        finished = true;
        return result;
      });
      await answered;
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(finished).toBe(false);
      release();
      expect(await running).toMatchObject({ status: 'ok', text: 'root answer', usage: { output: 10 } });
    } finally {
      release();
      await executor.close();
    }
  });

  it('reconciles pending owned requests when the event stream is silent', async () => {
    const { fake, executor } = setup((server) => {
      server.streamEvents = false;
      server.pendingRequests = async ({ sessionIDs }) => [
        ...sessionIDs.map((sessionID) => ({ id: 'owned', sessionID, kind: 'permission' as const, v2: false })),
        { id: 'other', sessionID: 'elsewhere', kind: 'permission', v2: false },
      ];
      server.behavior = (turn) => turn.busy();
      const reject = server.rejectPermission.bind(server);
      server.rejectPermission = async (input) => {
        await reject(input);
        const session = server.sessions.get(input.sessionID);
        const prompt = server.prompts[0];
        if (session && prompt) {
          const turn = new Turn(server, session, prompt);
          turn.assistant({text: 'approved independently'});
          turn.idle();
        }
      };
    });
    try {
      const result = await executor.run(request(), context().ctx);
      expect(result.status).toBe('ok');
      expect(fake.rejectedPermissions.map((entry) => entry.requestID)).toEqual(['owned']);
    } finally {
      await executor.close();
    }
  });

  it('reattaches after the event stream finishes cleanly', async () => {
    let connections = 0;
    const { executor } = setup((fake) => {
      const events = fake.events.bind(fake);
      fake.events = async function* (signal) {
        if (++connections === 1) return;
        yield* events(signal);
      };
      fake.behavior = async (turn) => {
        turn.busy();
        await new Promise((resolve) => setTimeout(resolve, 300));
        turn.assistant({ text: 'after reconnect', tokens: { output: 3 } });
        turn.idle();
      };
    });
    try {
      const { ctx, usage } = context();
      expect((await executor.run(request(), ctx)).text).toBe('after reconnect');
      expect(connections).toBe(2);
      expect(usage.at(-1)?.output).toBe(3);
    } finally {
      await executor.close();
    }
  });

  it('reads a new run’s OpenCode defaults without reusing the previous run’s cached profile', async () => {
    const { fake, executor } = setup();
    try {
      expect((await executor.run(request(), { ...context().ctx, runId: 'first' })).status).toBe('ok');
      fake.defaultAgentName = 'explore';
      expect((await executor.run(request(), { ...context().ctx, runId: 'second' })).status).toBe('ok');
      expect(fake.prompts.map((prompt) => prompt.agent)).toEqual(['build', 'explore']);
    } finally {
      await executor.close();
    }
  });

  it('does not submit a prompt when cancelled during session creation', async () => {
    const controller = new AbortController();
    const { fake, executor } = setup((server) => {
      const createSession = server.createSession.bind(server);
      server.createSession = async (input) => {
        const session = await createSession(input);
        controller.abort();
        return session;
      };
    });
    try {
      const result = await executor.run(request({ signal: controller.signal }), context().ctx);
      expect(result.error?.code).toBe('ABORTED');
      expect(fake.prompts).toHaveLength(0);
    } finally {
      await executor.close();
    }
  });

  it('tells a provider usage limit apart from other errors', async () => {
    const { executor } = setup((fake) => {
      fake.behavior = (turn) => {
        turn.busy();
        turn.assistant({ error: { name: 'APIError', data: { message: 'Too many requests', statusCode: 429, isRetryable: true, responseHeaders: { 'Retry-After': '30' } } } });
        turn.idle();
      };
    });
    const before = Date.now();
    const result = await executor.run(request(), context().ctx);
    expect(result.error).toMatchObject({ code: 'USAGE_LIMIT', retryable: true, message: 'Too many requests' });
    expect(result.error?.resetsAt).toBeGreaterThanOrEqual(before + 30_000);
  });

  it('maps OpenCode errors to stable codes', () => {
    expect(openCodeError({ name: 'ProviderAuthError', data: { providerID: 'x', message: 'bad key' } })).toEqual({ code: 'AUTH', message: 'bad key' });
    expect(openCodeError({ name: 'StructuredOutputError', data: { message: 'no output', retries: 2 } }).code).toBe('STRUCTURED_OUTPUT');
    expect(openCodeError({ name: 'ContextOverflowError', data: { message: 'too long' } }).code).toBe('CONTEXT');
    expect(openCodeError({ name: 'APIError', data: { message: 'down', statusCode: 503, isRetryable: true } })).toMatchObject({ code: 'PROVIDER', retryable: true });
    expect(openCodeError({ name: 'UnknownError', data: { message: 'Model not found: x/y' } }).code).toBe('MODEL');
    // Seen with a real provider on a failing network: no HTTP status, and advice meant for developers.
    const closed = 'Cannot connect to API: The socket connection was closed unexpectedly.';
    expect(openCodeError({ name: 'APIError', data: { message: `${closed} For more information, pass \`verbose: true\` in the second argument to fetch()`, isRetryable: true } }))
      .toEqual({ code: 'PROVIDER', message: closed, retryable: true });
    expect(openCodeError({ name: 'UnknownError', data: { message: 'unknown certificate verification error' } })).toMatchObject({ code: 'PROVIDER', retryable: true });
    expect(openCodeError({ name: 'UnknownError', data: { message: 'tool crashed' } }).code).toBe('AGENT_ERROR');
    // Seen with a valid key on a provider plan that lacks the model: changing the key does not help.
    expect(openCodeError({ name: 'APIError', data: { message: 'This model is not available in your subscription tier', statusCode: 403, isRetryable: false } }).code).toBe('MODEL');
    expect(openCodeError({ name: 'ProviderAuthError', data: { providerID: 'mistral', message: 'This model is not available in your subscription tier' } }).code).toBe('MODEL');
    expect(openCodeError({ name: 'APIError', data: { message: 'Invalid API key', statusCode: 401, isRetryable: false } }).code).toBe('AUTH');
    expect(openCodeError(undefined).code).toBe('AGENT_ERROR');
  });

  it('ends with an error when the session goes idle without answering', async () => {
    const { executor } = setup((fake) => {
      fake.behavior = (turn) => {
        turn.emit({ type: 'session.error', properties: { sessionID: turn.session.id, error: { name: 'ProviderAuthError', data: { providerID: 'deepseek', message: 'no key' } } } });
        turn.idle();
      };
    });
    const result = await executor.run(request(), context().ctx);
    expect(result.error).toEqual({ code: 'AUTH', message: 'no key' });
  });

  it('reports a harness error when OpenCode cannot be reached', async () => {
    const executor = new OpenCodeExecutor({
      connect: async () => {
        throw new Error('spawn opencode ENOENT');
      },
    });
    const result = await executor.run(request(), context().ctx);
    expect(result.error).toMatchObject({ code: 'HARNESS' });
    expect(result.error?.message).toContain('ENOENT');
  });
});

describe('OpenCode adapter in a run', () => {
  it('runs a pipeline, journals tool-restricted agents as potential writers and reports activity', async () => {
    const { fake, executor } = setup((fake) => {
      fake.behavior = (turn) => {
        turn.busy();
        turn.assistant({ text: `echo: ${turn.input.text}`, tokens: { output: 3 } });
        turn.idle();
      };
    });
    const result = await run(
      `return await pipeline(['a', 'b'],
         (item) => agent('first ' + item, { dw: { permissions: { mode: 'read-only' } } }),
         (prev) => agent('second ' + prev))`,
      { executors: [executor] },
    );
    await executor.close();
    expect(result.result).toEqual(['echo: second echo: first a', 'echo: second echo: first b']);
    expect(result.journal.entries.every((e) => e.call.canWrite)).toBe(true);
    expect(eventsOf(result.events, 'permission.gap')).toEqual([
      expect.objectContaining({ gap: 'read-only', call: expect.objectContaining({ label: 'first a' }) }),
      expect.objectContaining({ gap: 'read-only', call: expect.objectContaining({ label: 'first b' }) }),
    ]);
    expect(fake.sessions.size).toBe(4);
    expect(eventsOf(result.events, 'agent.activity').length).toBe(4);
    expect(result.usage.output).toBe(12);
  });

  it('refuses a model that is not provider/model before anything runs', async () => {
    const { fake, executor } = setup();
    const result = await run("try { await agent('x', { model: 'haiku' }) } catch (e) { return e.code }", { executors: [executor] });
    expect(result.result).toBe('CAPABILITY');
    expect(fake.sessions.size).toBe(0);
  });

  it('throws in the script when OpenCode gives up on the schema', async () => {
    const { executor } = setup((fake) => {
      fake.behavior = (turn) => {
        turn.busy();
        turn.assistant({ error: { name: 'StructuredOutputError', data: { message: 'Model did not produce structured output', retries: 0 } } });
        turn.idle();
      };
    });
    const { error } = await runFailing("await agent('x', { schema: { type: 'object', properties: {} } })", { executors: [executor] });
    expect(error.message).toContain('structured output');
  });
});
