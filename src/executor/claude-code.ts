/**
 * Claude Code adapter, through the Claude Agent SDK (D18). Read against
 * @anthropic-ai/claude-agent-sdk 0.3.348 (sdk.d.ts), 2026-12-15.
 *
 * One agent call is one `query()`: one Claude Code process, one session.
 * The SDK is imported on first use, so the runtime loads without it.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  Options,
  PermissionMode,
  SDKAssistantMessageError,
  SDKMessage,
  SDKResultMessage,
  SettingSource,
} from '@anthropic-ai/claude-agent-sdk';
import { errorInfo } from '../errors.js';
import { harnessEnvironment } from '../i18n.js';
import type { PermissionGap } from './permissions.js';
import { allowList, denyList, isReadOnlyTool, resolveTool, type AbstractTool } from './tools.js';
import {
  addUsage,
  emptyUsage,
  type AgentError,
  type AgentPermissions,
  type AgentRequest,
  type AgentResult,
  type AttemptTrace,
  type CallPlan,
  type CallPlanInput,
  type Executor,
  type ExecutorCapabilities,
  type ExecutorContext,
  type Usage,
} from './types.js';

/** What the adapter needs from a running query: its messages, and a way to end it. */
export interface ClaudeQueryHandle extends AsyncIterable<SDKMessage> {
  close(): void;
}

/** Signature of the SDK's `query()`, the seam used by tests. */
export type ClaudeQueryFunction = (params: { prompt: string; options?: Options }) => ClaudeQueryHandle;

export interface ClaudeCodeExecutorOptions {
  /** Executor id. Default 'claude-code'. */
  id?: string;
  /**
   * Extra environment of the Claude Code process, laid over the runtime's
   * own (a value of undefined removes a variable). Without it the process
   * inherits the runtime's environment as it is: ANTHROPIC_BASE_URL,
   * ANTHROPIC_AUTH_TOKEN and the like pass through, nothing is removed.
   */
  env?: Record<string, string | undefined>;
  /** Claude Code binary to run. Default: the one bundled with the SDK. */
  pathToClaudeCodeExecutable?: string;
  /** Settings files Claude Code loads. Default: all of them, as the CLI does. */
  settingSources?: SettingSource[];
  /** Turn limit of each agent. Default: none. */
  maxTurns?: number;
  /** Keep the session transcripts under ~/.claude/projects. Default true. */
  persistSession?: boolean;
  /** Skip non-managed lifecycle hooks for conversational drafting. */
  disableAllHooks?: boolean;
  /** Receives the stderr of the Claude Code process. */
  stderr?: (data: string) => void;
  /** Replaces the SDK's query() (tests). */
  query?: ClaudeQueryFunction;
}

export const CLAUDE_CODE_CAPABILITIES: ExecutorCapabilities = {
  // outputFormat json_schema: Claude Code validates and retries itself.
  structuredOutput: 'native',
  // Tool restrictions do not apply to configured hooks.
  enforceReadOnly: false,
  toolLists: true,
  // includePartialMessages: message_start / message_delta carry the usage.
  streamingUsage: true,
  cancel: true,
  mcp: true,
  skills: false,
  // Options.agent: the agent definition (settings or plugins) runs the session.
  agentType: true,
  // OpenTelemetry spans nested under TRACEPARENT (claudeTraceEnvironment).
  nativeTraces: true,
};

/** Native names of the abstract tools. null: Claude Code has no such tool. */
const CLAUDE_TOOLS: Record<AbstractTool, readonly string[] | null> = {
  read: ['Read'],
  grep: ['Grep'],
  glob: ['Glob'],
  list: null,
  webfetch: ['WebFetch'],
  websearch: ['WebSearch'],
  edit: ['Edit'],
  write: ['Write'],
  bash: ['Bash', 'PowerShell'],
  task: ['Agent'],
  todo: ['TodoWrite'],
  skill: ['Skill'],
  notebook: ['NotebookEdit'],
};

/** Built-in tools that change files or run commands, denied as a second fence in read-only mode. */
const CLAUDE_WRITE_BUILTINS = ['Edit', 'Write', 'NotebookEdit', 'Bash', 'PowerShell'];

/** Permission options of one query, and what could not be translated. */
export interface ClaudePermissionPlan {
  permissionMode: PermissionMode;
  /** Base set of built-in tools (Options.tools); undefined keeps Claude Code's default set. */
  tools?: string[];
  allowedTools: string[];
  disallowedTools: string[];
  /** No MCP tool at all: only the (empty) mcpServers option counts. */
  strictMcpConfig: boolean;
  gaps: PermissionGap[];
  readOnly: boolean;
}

/**
 * Abstract permissions (D6) in Claude Code's vocabulary.
 *
 * - write: permissionMode 'acceptEdits', as Claude Code's own workflow agents.
 * - read-only: only read-only built-ins exist (Options.tools), write tools
 *   are also denied, and no MCP tool is loaded. permissionMode 'default'.
 * - allow list: Options.tools keeps only the listed built-ins and
 *   allowedTools pre-approves them; MCP tools are kept only if listed.
 * - deny list: disallowedTools.
 * Without canUseTool, a call that would ask for approval is refused.
 */
export function translateClaudePermissions(permissions: AgentPermissions): ClaudePermissionPlan {
  const readOnly = permissions.mode === 'read-only';
  const allow = allowList(permissions.tools);
  const gaps: PermissionGap[] = [];
  const builtins = new Set<string>();
  const allowed = new Set<string>();
  const mcpAllowed: string[] = [];
  const refused: string[] = [];
  const unknown: string[] = [];

  if (allow) {
    for (const name of allow) {
      const tool = resolveTool(name);
      if (tool.kind === 'abstract') {
        if (readOnly && !isReadOnlyTool(tool.tool)) {
          refused.push(name);
          continue;
        }
        const natives = CLAUDE_TOOLS[tool.tool];
        if (natives === null) {
          unknown.push(name);
          continue;
        }
        for (const native of natives) {
          builtins.add(native);
          allowed.add(native);
        }
      } else if (readOnly) {
        // A native tool is not known to be read-only.
        refused.push(name);
      } else if (name.startsWith('mcp__')) {
        mcpAllowed.push(name);
        allowed.add(name);
      } else {
        builtins.add(name);
        allowed.add(name);
      }
    }
  } else if (readOnly) {
    for (const tool of ['read', 'grep', 'glob', 'webfetch', 'websearch'] as const) {
      for (const native of CLAUDE_TOOLS[tool] ?? []) builtins.add(native);
    }
  }

  const disallowed = new Set<string>(readOnly ? CLAUDE_WRITE_BUILTINS : []);
  for (const name of denyList(permissions.tools)) {
    const tool = resolveTool(name);
    // A denied tool that Claude Code does not have is denied already.
    const natives = tool.kind === 'abstract' ? (CLAUDE_TOOLS[tool.tool] ?? []) : [name];
    for (const native of natives) disallowed.add(native);
  }
  for (const name of disallowed) {
    builtins.delete(name);
    allowed.delete(name);
  }

  if (refused.length > 0) {
    gaps.push({
      kind: 'tool-lists',
      tools: refused,
      message: `Outils refusés en lecture seule car ils peuvent écrire ou n’offrent aucune garantie · ${refused.join(', ')}`, messageKey: 'permission.toolsRefusedReadOnly', params: { tools: refused.join(', ') }, origin: 'runtime',
    });
  }
  if (unknown.length > 0) {
    gaps.push({ kind: 'tool-lists', tools: unknown, message: `Outils refusés faute d’équivalent dans Claude Code · ${unknown.join(', ')}`, messageKey: 'permission.toolsWithoutEquivalent', params: { harness: 'Claude Code', tools: unknown.join(', ') }, origin: 'runtime' });
  }
  if (mcpAllowed.length > 0) {
    gaps.push({
      kind: 'tool-lists',
      tools: mcpAllowed,
      message:
        'Claude Code ne peut pas masquer uniquement les outils MCP absents de cette liste. Les autres restent disponibles selon les permissions des réglages.', messageKey: 'harness.claude.mcpAllowList', origin: 'runtime',
    });
  }
  if (readOnly) {
    gaps.push({
      kind: 'read-only',
      message: 'Claude Code limite les outils de l’agent. Les hooks configurés peuvent encore écrire. Le journal en tient compte à la reprise.', messageKey: 'harness.claude.readOnlyLimit', origin: 'runtime',
    });
  }

  return {
    permissionMode: readOnly ? 'default' : 'acceptEdits',
    ...(allow || readOnly ? { tools: [...builtins] } : {}),
    allowedTools: [...allowed],
    disallowedTools: [...disallowed],
    strictMcpConfig: readOnly || (allow !== undefined && mcpAllowed.length === 0),
    gaps,
    readOnly: false,
  };
}

export class ClaudeCodeExecutor implements Executor {
  readonly id: string;
  readonly protocolVersion = '3';
  readonly capabilities: ExecutorCapabilities = CLAUDE_CODE_CAPABILITIES;
  private readonly options: ClaudeCodeExecutorOptions;
  private loaded: Promise<ClaudeQueryFunction> | undefined;

  constructor(options: ClaudeCodeExecutorOptions = {}) {
    this.options = options;
    this.id = options.id ?? 'claude-code';
  }

  plan(input: CallPlanInput): CallPlan {
    const plan = translateClaudePermissions(input.permissions);
    if (plan.strictMcpConfig && Object.keys(input.mcpServers ?? {}).length > 0) {
      plan.gaps.push({ kind: 'mcp', message: 'La politique d’outils de Claude Code exclut les serveurs MCP sélectionnés.', messageKey: 'harness.claude.mcpExcluded', origin: 'runtime' });
    }
    return { gaps: plan.gaps, readOnly: plan.readOnly };
  }

  matchesModel(allowed: string, observed: string): boolean {
    return allowed === observed ||
      (['haiku', 'sonnet', 'opus', 'fable'].includes(allowed) && observed.startsWith(`claude-${allowed}-`));
  }

  async run(request: AgentRequest, ctx: ExecutorContext): Promise<AgentResult> {
    if (request.signal.aborted) return { status: 'error', error: { code: 'ABORTED', message: 'aborted' } };
    let query: ClaudeQueryFunction;
    try {
      query = await this.loadQuery();
    } catch (error) {
      return { status: 'error', error: { code: 'HARNESS', message: `cannot load the Claude Agent SDK: ${errorInfo(error).message}` } };
    }
    if (request.signal.aborted) return { status: 'error', error: { code: 'ABORTED', message: 'aborted' } };

    const permissions = translateClaudePermissions(request.permissions);
    const mcpEnv: NodeJS.ProcessEnv = {};
    const references = (values: Record<string, string> | undefined, index: number) => Object.fromEntries(
      Object.entries(values ?? {}).map(([name, value], sequence) => {
        const key = `DW_CLAUDE_MCP_${index}_${sequence}`;
        mcpEnv[key] = value;
        return [name, '${' + key + '}'];
      }),
    );
    const configuredMcp: Options['mcpServers'] = request.mcpServers === undefined || permissions.strictMcpConfig
      ? undefined : Object.fromEntries(Object.entries(request.mcpServers).map(([name, server], index) => [name,
        'command' in server
          ? { type: 'stdio', command: server.command, ...(server.args === undefined ? {} : { args: server.args }), env: references(server.env, index) }
          : { type: 'http', url: server.url, headers: references(server.headers, index) },
      ]));
    const abortController = new AbortController();
    const onAbort = () => abortController.abort(request.signal.reason);
    request.signal.addEventListener('abort', onAbort, { once: true });

    if (typeof request.effort === 'number') {
      ctx.onActivity({
        kind: 'notice',
        level: 'warning',
        code: 'EFFORT_IGNORED',
        message: `integer effort ${request.effort} is not an option of the Claude Agent SDK; the default effort is used`,
      });
    }

    let child: ChildProcess | undefined;
    let exited: Promise<void> | undefined;
    const options: Options = {
      abortController,
      cwd: request.cwd,
      includePartialMessages: true,
      verbatimPrompts: true,
      permissionPrompts: 'none',
      permissionMode: permissions.permissionMode,
      ...(permissions.tools === undefined ? {} : { tools: permissions.tools }),
      ...(permissions.allowedTools.length === 0 ? {} : { allowedTools: permissions.allowedTools }),
      ...(permissions.disallowedTools.length === 0 ? {} : { disallowedTools: permissions.disallowedTools }),
      ...(permissions.strictMcpConfig ? { strictMcpConfig: true, mcpServers: {} }
        : configuredMcp === undefined ? {} : { strictMcpConfig: true, mcpServers: configuredMcp }),
      ...(request.model === undefined ? {} : { model: request.model }),
      ...(request.allowedModels === undefined && !this.options.disableAllHooks ? {} : { settings: {
        ...(request.allowedModels === undefined ? {} : { availableModels: [...request.allowedModels] }),
        ...(this.options.disableAllHooks ? { disableAllHooks: true } : {}),
      } }),
      ...(typeof request.effort === 'string' ? { effort: request.effort } : {}),
      ...(request.schema === undefined ? {} : { outputFormat: { type: 'json_schema', schema: request.schema } }),
      ...(request.agentType === undefined ? {} : { agent: request.agentType }),
      ...(this.options.env === undefined && Object.keys(mcpEnv).length === 0 && process.env.DW_LANG === undefined && ctx.trace === undefined
        ? {} : { env: mergeEnv({ ...this.options.env, ...mcpEnv, ...(ctx.trace === undefined ? {} : claudeTraceEnvironment(ctx.trace)) }) }),
      ...(this.options.pathToClaudeCodeExecutable === undefined ? {} : { pathToClaudeCodeExecutable: this.options.pathToClaudeCodeExecutable }),
      ...(this.options.settingSources === undefined ? {} : { settingSources: this.options.settingSources }),
      ...(this.options.maxTurns === undefined ? {} : { maxTurns: this.options.maxTurns }),
      ...(this.options.persistSession === undefined ? {} : { persistSession: this.options.persistSession }),
      spawnClaudeCodeProcess: ({ command, args, cwd, env, signal }) => {
        const spawned = spawn(command, args, { cwd, env: mergeEnv(env), signal, stdio: 'pipe', windowsHide: true });
        child = spawned;
        exited = new Promise<void>((resolve) => {
          spawned.once('exit', () => resolve());
          // Failed startup can close the streams without emitting exit.
          spawned.once('close', () => resolve());
        });
        // The SDK also handles spawn errors. It can detach before our exit wait ends.
        spawned.on('error', () => undefined);
        const stderr = this.options.stderr;
        if (stderr) spawned.stderr.setEncoding('utf8').on('data', (data: string) => stderr(data));
        else spawned.stderr.resume();
        return spawned;
      },
      title: `dw ${ctx.runId} ${request.label}`.slice(0, 200),
    };

    const state = new ClaudeRunState(ctx, request.agentType);
    let handle: ClaudeQueryHandle | undefined;
    try {
      if (abortController.signal.aborted) return state.result(true);
      handle = query({ prompt: request.prompt, options });
      for await (const message of handle) {
        if (state.handle(message) === 'stop') break;
      }
    } catch (error) {
      if (!request.signal.aborted) state.thrown = error;
    } finally {
      request.signal.removeEventListener('abort', onAbort);
      try {
        handle?.close();
      } catch {
        // already closed
      }
    }
    const stopped = !child || !exited || await confirmClaudeExit(child, exited);
    return state.result(request.signal.aborted, stopped);
  }

  private loadQuery(): Promise<ClaudeQueryFunction> {
    if (this.options.query) return Promise.resolve(this.options.query);
    this.loaded ??= import('@anthropic-ai/claude-agent-sdk').then((sdk) => sdk.query);
    this.loaded.catch(() => {
      this.loaded = undefined;
    });
    return this.loaded;
  }
}

async function confirmClaudeExit(child: ChildProcess, exited: Promise<void>): Promise<boolean> {
  if (await exitWithin(exited, 3_000)) return child.signalCode === null;
  try {
    child.kill('SIGKILL');
  } catch {
    // An unsuccessful kill still requires an unconfirmed stop.
  }
  if (!await exitWithin(exited, 1_000)) {
    child.stdin?.destroy();
    child.stdout?.destroy();
    child.stderr?.destroy();
    child.unref();
  }
  // A signal can end the CLI before its own tools and children have shut down.
  return false;
}

async function exitWithin(exited: Promise<void>, ms: number): Promise<boolean> {
  const timer = new AbortController();
  try {
    return await Promise.race([exited.then(() => true), delay(ms, false, { signal: timer.signal })]);
  } finally {
    timer.abort();
  }
}

/**
 * Makes Claude Code export its spans (beta) under the agent's span, with
 * prompts and tool details: the receiver is the user's own (D25). Source:
 * https://code.claude.com/docs/en/monitoring-usage, read on 2026-12-19. In
 * `-p` and Agent SDK sessions, the interaction span becomes a child of
 * TRACEPARENT; checked with Claude Code 2.1.353. Metrics and logs stay off
 * unless the user configured them.
 */
export function claudeTraceEnvironment(trace: AttemptTrace, env: Record<string, string | undefined> = process.env): Record<string, string> {
  const resource = Object.entries(trace.resource).map(([key, value]) => `${key}=${encodeURIComponent(value)}`);
  const existing = env['OTEL_RESOURCE_ATTRIBUTES']?.trim();
  return {
    CLAUDE_CODE_ENABLE_TELEMETRY: '1',
    CLAUDE_CODE_ENHANCED_TELEMETRY_BETA: '1',
    OTEL_TRACES_EXPORTER: 'otlp',
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: trace.endpoint,
    OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: 'http/protobuf',
    OTEL_TRACES_EXPORT_INTERVAL: '1000',
    OTEL_RESOURCE_ATTRIBUTES: [existing, ...resource].filter(Boolean).join(','),
    OTEL_LOG_USER_PROMPTS: '1',
    OTEL_LOG_TOOL_DETAILS: '1',
    OTEL_LOG_TOOL_CONTENT: '1',
    TRACEPARENT: trace.traceparent,
    ...(env['OTEL_METRICS_EXPORTER'] ? {} : { OTEL_METRICS_EXPORTER: 'none' }),
    ...(env['OTEL_LOGS_EXPORTER'] ? {} : { OTEL_LOGS_EXPORTER: 'none' }),
  };
}

/** The runtime's environment with `extra` laid over it; undefined removes a variable. */
export function mergeEnv(extra: Record<string, string | undefined>): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = harnessEnvironment({ ...process.env });
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  delete env['DW_LANG'];
  return env;
}

const AUTH_ERRORS: ReadonlySet<SDKAssistantMessageError> = new Set([
  'authentication_failed',
  'oauth_org_not_allowed',
  'account_on_hold',
  'verification_required',
  'cloud_credential_error',
]);

/** Everything read from the message stream of one query. */
class ClaudeRunState {
  thrown: unknown;
  private model: string | undefined;
  private session: string | undefined;
  private final: SDKResultMessage | undefined;
  private assistantError: SDKAssistantMessageError | undefined;
  private usageLimit: { resetsAt?: number } | undefined;
  private capabilityError: string | undefined;
  /** Usage of each API message (message id), from the stream events. */
  private readonly messageUsage = new Map<string, Usage>();
  /** Message being streamed, per thread (main thread: ''; a subagent: its tool_use id). */
  private readonly streaming = new Map<string, string>();
  private readonly toolNames = new Map<string, string>();

  constructor(
    private readonly ctx: ExecutorContext,
    private readonly agentType: string | undefined,
  ) {}

  handle(message: SDKMessage): 'stop' | undefined {
    switch (message.type) {
      case 'system':
        return this.onSystem(message);
      case 'stream_event':
        this.onStreamEvent(message.event, message.parent_tool_use_id);
        return undefined;
      case 'assistant':
        this.onAssistant(message);
        return undefined;
      case 'user':
        this.onUser(message);
        return undefined;
      case 'rate_limit_event': {
        const info = message.rate_limit_info;
        if (info.status === 'rejected') {
          this.usageLimit = info.resetsAt === undefined ? {} : { resetsAt: toMs(info.resetsAt) };
          this.ctx.onActivity({ kind: 'notice', level: 'warning', code: 'USAGE_LIMIT', message: `usage limit reached${resetText(this.usageLimit.resetsAt)}` });
        } else if (info.status === 'allowed_warning') {
          this.ctx.onActivity({ kind: 'notice', level: 'info', code: 'USAGE_LIMIT_WARNING', message: 'close to the usage limit' });
        }
        return undefined;
      }
      case 'result':
        this.final = message;
        return undefined;
      default:
        return undefined;
    }
  }

  private onSystem(message: Extract<SDKMessage, { type: 'system' }>): 'stop' | undefined {
    if (message.subtype === 'init') {
      this.model = message.model;
      this.session = message.session_id;
      if (this.agentType !== undefined && Array.isArray(message.agents) && !message.agents.includes(this.agentType)) {
        this.capabilityError = `Claude Code has no agent type "${this.agentType}" (known: ${message.agents.join(', ') || 'none'})`;
        return 'stop';
      }
    } else if (message.subtype === 'api_retry') {
      if (message.usage_limit) this.usageLimit = { resetsAt: toMs(message.usage_limit.resets_at) };
      this.ctx.onActivity({
        kind: 'notice',
        level: 'warning',
        code: message.usage_limit ? 'USAGE_LIMIT' : 'API_RETRY',
        message: `API retry ${message.attempt}/${message.max_retries} in ${message.retry_delay_ms} ms (${message.error}${message.error_status === null ? '' : `, status ${message.error_status}`})`,
      });
    }
    return undefined;
  }

  private onStreamEvent(event: Extract<SDKMessage, { type: 'stream_event' }>['event'], parent: string | null): void {
    const thread = parent ?? '';
    if (event.type === 'message_start') {
      const u = event.message.usage;
      this.streaming.set(thread, event.message.id);
      this.messageUsage.set(event.message.id, {
        input: num(u.input_tokens),
        output: num(u.output_tokens),
        cacheRead: num(u.cache_read_input_tokens),
        cacheWrite: num(u.cache_creation_input_tokens),
      });
      this.reportUsage();
    } else if (event.type === 'message_delta') {
      const id = this.streaming.get(thread);
      const previous = id === undefined ? undefined : this.messageUsage.get(id);
      if (id === undefined || previous === undefined) return;
      const u = event.usage;
      // message_delta usage is cumulative for the message; null keeps the value from message_start.
      this.messageUsage.set(id, {
        input: u.input_tokens ?? previous.input,
        output: num(u.output_tokens),
        cacheRead: u.cache_read_input_tokens ?? previous.cacheRead,
        cacheWrite: u.cache_creation_input_tokens ?? previous.cacheWrite,
      });
      this.reportUsage();
    }
  }

  private onAssistant(message: Extract<SDKMessage, { type: 'assistant' }>): void {
    if (message.error !== undefined) this.assistantError = message.error;
    const parent = message.parent_tool_use_id === null ? {} : { parent: message.parent_tool_use_id };
    const api = message.message;
    // Without stream events for this message (older CLI), its own usage snapshot counts.
    if (typeof api.id === 'string' && !this.messageUsage.has(api.id) && api.usage) {
      this.messageUsage.set(api.id, {
        input: num(api.usage.input_tokens),
        output: num(api.usage.output_tokens),
        cacheRead: num(api.usage.cache_read_input_tokens),
        cacheWrite: num(api.usage.cache_creation_input_tokens),
      });
      this.reportUsage();
    }
    for (const block of api.content ?? []) {
      if (block.type === 'text') {
        if (block.text.trim() !== '') this.ctx.onActivity({ kind: 'text', text: block.text, ...parent });
      } else if (block.type === 'tool_use' || block.type === 'server_tool_use' || block.type === 'mcp_tool_use') {
        this.toolNames.set(block.id, block.name);
        this.ctx.onActivity({ kind: 'tool-call', id: block.id, tool: block.name, input: block.input, ...parent });
      }
    }
  }

  private onUser(message: Extract<SDKMessage, { type: 'user' }>): void {
    const content = message.message.content;
    if (!Array.isArray(content)) return;
    const parent = message.parent_tool_use_id === null ? {} : { parent: message.parent_tool_use_id };
    for (const block of content) {
      if (block.type !== 'tool_result') continue;
      const tool = this.toolNames.get(block.tool_use_id);
      this.ctx.onActivity({
        kind: 'tool-result',
        id: block.tool_use_id,
        ok: block.is_error !== true,
        ...(tool === undefined ? {} : { tool }),
        output: toolResultText(block.content),
        ...parent,
      });
    }
  }

  private reportUsage(): void {
    this.ctx.onUsage(this.streamedUsage());
  }

  private streamedUsage(): Usage {
    const total = emptyUsage();
    for (const usage of this.messageUsage.values()) addUsage(total, usage);
    return total;
  }

  /** modelUsage of the result covers every model call of the query (subagents included); the stream is the fallback. */
  private finalUsage(): Usage {
    const result = this.final;
    if (!result) return this.streamedUsage();
    const models = Object.values(result.modelUsage ?? {});
    let usage: Usage;
    if (models.length > 0) {
      usage = emptyUsage();
      for (const m of models) {
        usage.input += num(m.inputTokens);
        usage.output += num(m.outputTokens);
        usage.cacheRead += num(m.cacheReadInputTokens);
        usage.cacheWrite += num(m.cacheCreationInputTokens);
      }
    } else {
      usage = this.streamedUsage();
    }
    if (typeof result.total_cost_usd === 'number' && Number.isFinite(result.total_cost_usd)) usage.costUsd = result.total_cost_usd;
    return usage;
  }

  result(aborted: boolean, stopped = true): AgentResult {
    const observedModels = Object.keys(this.final?.modelUsage ?? {});
    const base: Pick<AgentResult, 'usage' | 'model' | 'session' | 'observedModels'> = {
      usage: this.finalUsage(),
      ...(this.model === undefined ? {} : { model: this.model }),
      ...(this.session === undefined ? {} : { session: this.session }),
      ...(observedModels.length === 0 ? {} : { observedModels }),
    };
    const fail = (error: AgentError): AgentResult => ({ status: 'error', error, ...base });
    if (!stopped) return fail({ code: 'STOP_UNCONFIRMED', message: 'Claude Code did not confirm a clean subprocess shutdown' });
    if (this.capabilityError !== undefined) return fail({ code: 'CAPABILITY', message: this.capabilityError });
    if (aborted) return fail({ code: 'ABORTED', message: 'aborted' });
    const result = this.final;
    if (!result) {
      const reason = this.thrown === undefined ? 'Claude Code ended without a result' : errorInfo(this.thrown).message;
      return fail({ code: this.thrown === undefined ? 'HARNESS' : classifyThrown(reason), message: reason });
    }
    if (result.subtype === 'success') {
      if (!result.is_error) {
        return {
          status: 'ok',
          text: result.result,
          ...(result.structured_output === undefined ? {} : { structured: result.structured_output }),
          ...base,
        };
      }
      return fail(this.classify(result.result, result.api_error_status ?? null, result.terminal_reason));
    }
    const detail = result.errors.join('; ');
    switch (result.subtype) {
      case 'error_max_structured_output_retries':
        return fail({ code: 'STRUCTURED_OUTPUT', message: `Claude Code produced no output matching the schema${detail ? `: ${detail}` : ''}` });
      case 'error_max_turns':
        return fail({ code: 'MAX_TURNS', message: `turn limit reached${detail ? `: ${detail}` : ''}` });
      default:
        return fail(this.classify(detail || result.subtype, null, result.terminal_reason));
    }
  }

  private classify(message: string, status: number | null, terminal: string | undefined): AgentError {
    const text = message || 'the agent failed';
    if (this.usageLimit || this.assistantError === 'rate_limit' || status === 429) {
      const resetsAt = this.usageLimit?.resetsAt;
      return { code: 'USAGE_LIMIT', message: text, retryable: true, ...(resetsAt === undefined ? {} : { resetsAt }) };
    }
    const assistant = this.assistantError;
    if ((assistant !== undefined && AUTH_ERRORS.has(assistant)) || status === 401 || status === 403) return { code: 'AUTH', message: text };
    if (assistant === 'billing_error' || status === 402) return { code: 'BILLING', message: text };
    if (assistant === 'model_not_found' || status === 404) return { code: 'MODEL', message: text };
    if (assistant === 'max_output_tokens') return { code: 'OUTPUT_LENGTH', message: text };
    if (terminal === 'prompt_too_long') return { code: 'CONTEXT', message: text };
    if (assistant === 'overloaded' || assistant === 'server_error' || (status !== null && status >= 500)) {
      return { code: 'PROVIDER', message: text, retryable: true };
    }
    return { code: 'AGENT_ERROR', message: text };
  }
}

/** A thrown error that says the process could not start is the harness's fault. */
function classifyThrown(message: string): string {
  return /ENOENT|not found|spawn|executable/i.test(message) ? 'HARNESS' : 'AGENT_ERROR';
}

function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part: unknown) => {
      const p = part as { type?: unknown; text?: unknown };
      return p && p.type === 'text' && typeof p.text === 'string' ? p.text : `[${String(p?.type ?? 'content')}]`;
    })
    .join('\n');
}

/** Rate limit reset times come in seconds; a value already in milliseconds is kept. */
function toMs(value: number): number {
  return value < 1e12 ? value * 1000 : value;
}

function resetText(resetsAt: number | undefined): string {
  return resetsAt === undefined ? '' : `, resets at ${new Date(resetsAt).toISOString()}`;
}

function num(value: number | null | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}
