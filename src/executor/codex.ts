import { WorkflowError, errorInfo } from '../errors.js';
import { currentLocale, harnessEnvironment } from '../i18n.js';
import { CodexAppServer, CodexRpcError, rpcObject, waitForCodex, type RpcObject } from './codex-api.js';
import { codexProfile } from './codex-profile.js';
import { localizeGap, permissionGaps } from './permissions.js';
import type { ProfileProvider } from './profile.js';
import { allowList, denyList } from './tools.js';
import {
  type AgentActivity, type AgentError, type AgentRequest, type AgentResult, type CallPlan, type CallPlanInput,
  type Executor, type ExecutorCapabilities, type ExecutorContext, type JsonSchema, type Usage,
} from './types.js';

export const CODEX_CAPABILITIES: ExecutorCapabilities = {
  // The runtime validates and retries. Guide compatible turns with Codex's native format as well.
  structuredOutput: 'none',
  enforceReadOnly: false,
  toolLists: false,
  streamingUsage: true,
  cancel: true,
  mcp: true,
  skills: false,
  agentType: false,
};

export interface CodexExecutorOptions {
  /** Codex CLI executable. Defaults to `codex` on PATH. */
  executable?: string;
  /** Added to the subprocess environment, e.g. CODEX_HOME or OPENAI_BASE_URL. */
  env?: NodeJS.ProcessEnv;
  provider?: ProfileProvider;
  builder?: boolean;
}

const START_TIMEOUT_MS = 15_000;
const STOP_TIMEOUT_MS = 5_000;

/** One fresh thread and turn per attempt, via the Codex App Server v2 protocol. */
export class CodexExecutor implements Executor {
  readonly id = 'codex';
  readonly protocolVersion = '2';
  readonly capabilities = CODEX_CAPABILITIES;

  constructor(private readonly options: CodexExecutorOptions = {}) {}

  plan(input: CallPlanInput): CallPlan {
    if (input.agentType !== undefined) throw new WorkflowError('CAPABILITY', 'Codex does not support agentType');
    if (input.allowedModels !== undefined && (input.model === undefined || !input.allowedModels.includes(input.model))) {
      throw new WorkflowError('NOT_AUTHORIZED', 'Codex requires an explicit allowed model when a model list is configured');
    }
    const gaps = permissionGaps(input.permissions, this.capabilities).map((gap) => gap.kind === 'read-only'
      ? localizeGap({
        kind: 'read-only',
        message: 'Codex limite les fichiers et le terminal à la lecture seule. Les hooks et les outils MCP configurés peuvent encore écrire.',
        messageKey: 'harness.codex.readOnlyLimit',
        origin: 'runtime',
      }, currentLocale(), 'runtime')
      : gap);
    for (const gap of gaps) {
      if (gap.kind !== 'read-only') {
        gap.tools = [...new Set([...(allowList(input.permissions.tools) ?? []), ...denyList(input.permissions.tools)])];
      }
    }
    return { gaps, readOnly: false };
  }

  async run(request: AgentRequest, ctx: ExecutorContext): Promise<AgentResult> {
    if (request.signal.aborted) return failure({ code: 'ABORTED', message: 'Codex agent interrupted' });
    this.plan(request);

    const disableDelegation = request.allowedModels !== undefined || request.budget !== undefined;
    const turn = new CodexTurn(ctx, request.allowedModels, disableDelegation);
    let server: CodexAppServer | undefined;
    let result: AgentResult;
    try {
      const managed = this.options.builder ? {} : request.mcpServers;
      const launch = (servers: typeof managed, disabled?: readonly string[]) => {
        const profile = codexProfile(this.options.provider, servers, this.options.builder === true, disabled);
        return new CodexAppServer(
          this.options.executable ?? 'codex', request.cwd, harnessEnvironment({ ...process.env, ...this.options.env, ...profile.env }),
          disableDelegation, (method, params) => turn.receive(method, params), profile.overrides,
        );
      };
      server = launch(undefined);
      await initializeCodex(server, request.signal);
      if (managed !== undefined) {
        let actual = await codexMcpServers(server, request);
        const reserved = new Set(Object.keys(actual));
        const selected = Object.fromEntries(Object.entries(managed).map(([name, value]) => {
          // Avoid inheriting headers or credentials from a transport that
          // happened to use the same name in the user's native config.
          let effective = name;
          while (reserved.has(effective)) effective = `dw-${effective}`;
          reserved.add(effective);
          return [effective, value];
        }));
        const expected = new Set(Object.keys(selected));
        const extra = Object.keys(actual).filter((name) => actual[name] === true);
        if (extra.length !== 0 || expected.size !== 0) {
          // CLI TOML tables merge with inherited MCP servers. Disable them
          // by name, and use fresh names for transports defined by DW.
          await server.close();
          server = launch(selected, extra);
          await initializeCodex(server, request.signal);
          actual = await codexMcpServers(server, request);
        }
        const enabled = Object.keys(actual).filter((name) => actual[name] === true);
        if (enabled.length !== expected.size || enabled.some((name) => !expected.has(name))) {
          throw new WorkflowError('CAPABILITY', 'Codex n’a pas appliqué la sélection des serveurs MCP du profil.', { messageKey: 'harness.codex.mcpNotApplied' });
        }
      }
      result = await this.runTurn(server, turn, request, ctx);
    } catch (error) {
      result = request.signal.aborted ? failure({ code: 'ABORTED', message: 'Codex agent interrupted' })
        : failure({ code: error instanceof WorkflowError ? error.code : 'HARNESS', message: errorInfo(error).message });
    } finally {
      await server?.close();
    }
    return { ...result, ...turn.metadata() };
  }

  private async runTurn(server: CodexAppServer, turn: CodexTurn, request: AgentRequest, ctx: ExecutorContext): Promise<AgentResult> {
    const signal = AbortSignal.any([request.signal, turn.policyViolation.signal]);
    const startup = AbortSignal.any([signal, AbortSignal.timeout(START_TIMEOUT_MS)]);
    const outputSchema = codexOutputSchema(request.schema);
    let submitted = false;
    try {
      const sandbox = request.permissions.mode === 'read-only' ? 'read-only' : 'workspace-write';
      const started = await waitForCodex(server.request('thread/start', {
        cwd: request.cwd, sandbox, approvalPolicy: 'never', model: request.model,
        ...(this.options.builder ? { ephemeral: true } : {}),
      }), startup);
      turn.threadId = text(rpcObject(started['thread'])['id']);
      const model = text(started['model']);
      if (!turn.threadId || !model) throw new Error('Codex thread/start omitted the thread ID or model');
      turn.observeModel(model);
      if (turn.policyViolation.signal.aborted) return failure(stopReason(turn));
      const sandboxType = sandbox === 'read-only' ? 'readOnly' : 'workspaceWrite';
      if (rpcObject(started['sandbox'])['type'] !== sandboxType || started['approvalPolicy'] !== 'never') {
        return failure({ code: 'CAPABILITY', message: `Codex could not apply sandbox ${sandbox} with approvals disabled` });
      }
      if (turn.delegationDisabled) {
        const config = await waitForCodex(server.request('experimentalFeature/list', { threadId: turn.threadId, limit: 1000 }), startup);
        const flags = config['data'];
        const multiAgent = Array.isArray(flags) ? flags.find((flag: unknown) => rpcObject(flag)['name'] === 'multi_agent') : undefined;
        if (rpcObject(multiAgent)['enabled'] !== false) {
          return failure({ code: 'CAPABILITY', message: 'Codex did not confirm multi-agent delegation is disabled' });
        }
      }
      if (typeof request.effort === 'number') {
        ctx.onActivity({ kind: 'notice', level: 'info', code: 'EFFORT_IGNORED', message: 'Codex uses its default reasoning effort when the workflow supplies an integer.' });
      }
      startup.throwIfAborted();
      submitted = true;
      const startTurn = server.request('turn/start', {
        threadId: turn.threadId,
        input: [{ type: 'text', text: request.prompt, text_elements: [] }],
        effort: typeof request.effort === 'string' ? request.effort : undefined,
        outputSchema,
      }).catch((error: unknown) => {
        // A rejection from the server confirms that it refused to start the turn.
        if (error instanceof CodexRpcError) submitted = false;
        throw error;
      });
      // After submission, wait for the turn ID even if a stop was requested.
      const accepted = await waitForCodex(startTurn, AbortSignal.timeout(STOP_TIMEOUT_MS));
      turn.turnId = text(rpcObject(accepted['turn'])['id']) ?? turn.turnId;
      if (!turn.turnId) throw new Error('Codex turn/start omitted the turn ID');
      await waitForCodex(Promise.race([turn.completion.promise, server.disconnect]), signal);
      if (signal.aborted) return failure(stopReason(turn));
      return turn.result(outputSchema !== undefined);
    } catch (error) {
      if (submitted && !turn.finished && turn.threadId && turn.turnId) {
        // The interrupt RPC acknowledges the request. The terminal notification confirms the stop.
        void server.request('turn/interrupt', { threadId: turn.threadId, turnId: turn.turnId }).catch(() => undefined);
        await waitForCodex(Promise.race([turn.completion.promise, server.disconnect]), AbortSignal.timeout(STOP_TIMEOUT_MS))
          .catch(() => undefined);
      }
      if (submitted && !turn.finished) {
        return failure({ code: 'STOP_UNCONFIRMED', message: `Codex could not confirm the turn stopped (${errorInfo(error).message})` });
      }
      if (signal.aborted) return failure(stopReason(turn));
      if (error instanceof CodexRpcError) {
        return failure(turn.classifyError(error.body, outputSchema !== undefined, 'HARNESS'));
      }
      return failure({ code: 'HARNESS', message: errorInfo(error).message });
    }
  }
}

export async function initializeCodex(server: CodexAppServer, signal: AbortSignal): Promise<void> {
  await waitForCodex(server.request('initialize', {
    clientInfo: { name: 'workflow_runtime', title: 'Dynamic Workflow Runtime', version: '0.0.0' },
  }), AbortSignal.any([signal, AbortSignal.timeout(START_TIMEOUT_MS)]));
  server.initialized();
}

async function codexMcpServers(server: CodexAppServer, request: AgentRequest): Promise<Record<string, boolean>> {
  const result = await waitForCodex(server.request('config/read', { cwd: request.cwd }),
    AbortSignal.any([request.signal, AbortSignal.timeout(START_TIMEOUT_MS)]));
  if (result['config'] === null || typeof result['config'] !== 'object') {
    throw new WorkflowError('CAPABILITY', 'Impossible de vérifier les serveurs MCP de Codex.', { messageKey: 'harness.codex.mcpUnverifiable' });
  }
  return Object.fromEntries(Object.entries(rpcObject(rpcObject(result['config'])['mcp_servers']))
    .map(([name, configuration]) => [name, rpcObject(configuration)['enabled'] !== false]));
}

class CodexTurn {
  threadId: string | undefined;
  turnId: string | undefined;
  finished: RpcObject | undefined;
  model: string | undefined;
  usage: Usage | undefined;
  readonly models = new Set<string>();
  readonly completion = Promise.withResolvers<void>();
  readonly policyViolation = new AbortController();
  private readonly startedTools = new Set<string>();
  private answer: string | undefined;
  private finalAnswer: string | undefined;
  private reportedDelegation = false;

  constructor(
    private readonly ctx: ExecutorContext,
    private readonly allowedModels: readonly string[] | undefined,
    readonly delegationDisabled: boolean,
  ) {}

  observeModel(model: string, main = true): void {
    this.models.add(model);
    if (main) this.model = model;
    if (this.allowedModels !== undefined && !this.allowedModels.includes(model)) {
      this.policyViolation.abort({ code: 'CAPABILITY', message: `Codex reported an unapproved model "${model}"` } satisfies AgentError);
    }
  }

  receive(method: string, params: RpcObject): void {
    if (!this.threadId || params['threadId'] !== this.threadId) return;
    const turn = rpcObject(params['turn']);
    const turnId = text(params['turnId']) ?? text(turn['id']);
    if (!turnId || (this.turnId && this.turnId !== turnId)) return;
    this.turnId = turnId;
    switch (method) {
      case 'turn/completed':
        if (turn['status'] !== 'completed' && turn['status'] !== 'failed' && turn['status'] !== 'interrupted') return;
        this.finished = turn;
        this.completion.resolve();
        break;
      case 'thread/tokenUsage/updated': {
        const total = rpcObject(rpcObject(params['tokenUsage'])['total']);
        if (typeof total['outputTokens'] !== 'number') break;
        const input = tokens(total['inputTokens']);
        const cacheRead = Math.min(input, tokens(total['cachedInputTokens']));
        this.usage = { input: input - cacheRead, output: tokens(total['outputTokens']), cacheRead, cacheWrite: tokens(total['cacheWriteInputTokens']) };
        this.ctx.onUsage(this.usage);
        break;
      }
      case 'item/started':
      case 'item/completed':
        this.item(rpcObject(params['item']), method === 'item/completed');
        break;
      case 'model/rerouted': {
        const model = text(params['toModel']);
        if (model) this.observeModel(model);
        break;
      }
      case 'error': {
        const message = text(rpcObject(params['error'])['message']);
        if (params['willRetry'] === true && message) this.ctx.onActivity({ kind: 'notice', level: 'warning', code: 'API_RETRY', message });
        break;
      }
    }
  }

  result(nativeSchema: boolean): AgentResult {
    const status = this.finished?.['status'];
    if (status === 'interrupted') return failure({ code: 'ABORTED', message: 'Codex agent interrupted' });
    if (status === 'failed') return failure(this.classifyError(rpcObject(this.finished?.['error']), nativeSchema));
    if (status !== 'completed') return failure({ code: 'HARNESS', message: 'Codex returned an unknown terminal turn status' });
    const items = this.finished?.['items'];
    if (this.answer === undefined && this.finalAnswer === undefined && Array.isArray(items)) {
      for (const item of items) this.noteAnswer(rpcObject(item));
    }
    return { status: 'ok', text: this.finalAnswer ?? this.answer ?? '' };
  }

  classifyError(error: RpcObject, nativeSchema: boolean, fallback?: string): AgentError {
    const normalized = codexError(error, fallback);
    if (!nativeSchema || this.startedTools.size > 0 || (this.usage?.output ?? 0) > 0) return normalized;
    const detail = `${normalized.message}\n${text(error['additionalDetails']) ?? ''}`;
    if (/\binvalid_json_schema\b|invalid schema for response[_ ]format/i.test(detail) ||
      /(?:text\.format|response_format|outputSchema)[^\n]{0,100}(?:not supported|unsupported)/i.test(detail)) {
      return { ...normalized, code: 'OUTPUT_SCHEMA_REJECTED' };
    }
    return normalized;
  }

  metadata(): Pick<AgentResult, 'usage' | 'session' | 'model' | 'observedModels'> {
    return {
      ...(this.usage === undefined ? {} : { usage: this.usage }),
      ...(this.threadId === undefined ? {} : { session: this.threadId }),
      ...(this.model === undefined ? {} : { model: this.model, observedModels: [...this.models] }),
    };
  }

  private noteAnswer(item: RpcObject): void {
    const answer = text(item['text']);
    if (item['type'] !== 'agentMessage' || answer === undefined || item['phase'] === 'commentary') return;
    if (item['phase'] === 'final_answer') this.finalAnswer = answer;
    else this.answer = answer;
  }

  private item(item: RpcObject, completed: boolean): void {
    if (item['type'] === 'agentMessage' && completed) {
      this.noteAnswer(item);
      const message = text(item['text']);
      if (message) this.ctx.onActivity({ kind: 'text', text: message });
    }
    if (item['type'] === 'subAgentActivity' && item['kind'] === 'started') {
      const model = text(item['model']);
      if (model) this.observeModel(model, false);
    }
    const delegated = (item['type'] === 'subAgentActivity' && item['kind'] === 'started') ||
      (item['type'] === 'collabAgentToolCall' && item['tool'] === 'spawnAgent' &&
        Array.isArray(item['receiverThreadIds']) && item['receiverThreadIds'].length > 0);
    if (delegated && !this.reportedDelegation) {
      this.reportedDelegation = true;
      if (this.delegationDisabled) {
        this.policyViolation.abort({ code: 'CAPABILITY', message: 'Codex delegated a turn whose policy requires root-only execution' } satisfies AgentError);
      } else {
        this.ctx.onActivity({ kind: 'notice', level: 'warning', code: 'USAGE_INCOMPLETE', message: 'Codex usage covers the main thread. Delegated threads report usage separately.' });
      }
    }
    const id = text(item['id']);
    const tool = codexTool(item);
    if (id === undefined || tool === undefined) return;
    if (!this.startedTools.has(id)) {
      this.startedTools.add(id);
      this.ctx.onActivity({ kind: 'tool-call', id, ...tool.call });
    }
    if (completed) this.ctx.onActivity({ kind: 'tool-result', id, tool: tool.call.tool, ...tool.result });
  }
}

function codexTool(item: RpcObject): {
  call: Pick<Extract<AgentActivity, { kind: 'tool-call' }>, 'tool' | 'input'>;
  result: Pick<Extract<AgentActivity, { kind: 'tool-result' }>, 'ok' | 'output'>;
} | undefined {
  const ok = item['status'] === 'completed';
  switch (item['type']) {
    case 'commandExecution': {
      const output = text(item['aggregatedOutput']);
      return { call: { tool: 'bash', input: item['command'] }, result: { ok: ok && item['exitCode'] === 0, ...(output === undefined ? {} : { output }) } };
    }
    case 'fileChange':
      return { call: { tool: 'edit', input: item['changes'] }, result: { ok } };
    case 'mcpToolCall': {
      const output = text(rpcObject(item['error'])['message']);
      return {
        call: { tool: `${text(item['server']) ?? 'mcp'}/${text(item['tool']) ?? 'tool'}`, input: item['arguments'] },
        result: { ok, ...(output === undefined ? {} : { output }) },
      };
    }
    case 'webSearch':
      return { call: { tool: 'websearch', input: item['query'] }, result: { ok: true } };
    case 'collabAgentToolCall':
      return { call: { tool: text(item['tool']) ?? 'task', input: item['prompt'] }, result: { ok } };
    default:
      return undefined;
  }
}

const CODEX_ERRORS = new Map<string, Pick<AgentError, 'code' | 'retryable'>>([
  ['usageLimitExceeded', { code: 'USAGE_LIMIT', retryable: true }],
  ['rateLimitExceeded', { code: 'USAGE_LIMIT', retryable: true }],
  ['unauthorized', { code: 'AUTH', retryable: false }],
  ['apiKeySpendLimitExceeded', { code: 'BILLING', retryable: false }],
  ['projectSpendLimitExceeded', { code: 'BILLING', retryable: false }],
  ['organizationSpendLimitExceeded', { code: 'BILLING', retryable: false }],
  ['modelNotFound', { code: 'MODEL', retryable: false }],
  ['serverOverloaded', { code: 'PROVIDER', retryable: true }],
  ['internalServerError', { code: 'PROVIDER', retryable: true }],
  ['contextWindowExceeded', { code: 'CONTEXT', retryable: false }],
  ['misalignmentPolicyViolation', { code: 'CONTENT_FILTER', retryable: false }],
]);

function codexError(error: RpcObject, fallback = 'AGENT_ERROR'): AgentError {
  const info = error['codexErrorInfo'];
  const kind = text(info) ?? Object.keys(rpcObject(info))[0] ?? '';
  const status = rpcObject(rpcObject(info)[kind])['httpStatusCode'];
  const http = status === 401 || status === 403 ? 'unauthorized'
    : status === 402 ? 'apiKeySpendLimitExceeded'
    : status === 429 ? 'rateLimitExceeded'
    : typeof status === 'number' && status >= 500 ? 'internalServerError'
    : '';
  return { ...(CODEX_ERRORS.get(kind) ?? CODEX_ERRORS.get(http) ?? { code: fallback }), message: text(error['message']) ?? 'Codex turn failed' };
}

function failure(error: AgentError): AgentResult {
  return { status: 'error', error };
}

function stopReason(turn: CodexTurn): AgentError {
  return turn.policyViolation.signal.aborted
    ? turn.policyViolation.signal.reason as AgentError
    : { code: 'ABORTED', message: 'Codex agent interrupted' };
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function tokens(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0;
}

// Only send simple, closed schemas natively. Open-ended objects and other
// workflow schema keywords still use the runtime's JSON prompt and validation.
function codexOutputSchema(schema: JsonSchema | undefined): JsonSchema | undefined {
  const size = { properties: 0, nameBytes: 0 };
  return schema?.['type'] === 'object' && isSimpleStrictSchema(schema, 1, size) ? schema : undefined;
}

function isSimpleStrictSchema(raw: unknown, depth: number, size: { properties: number; nameBytes: number }): boolean {
  const schema = rpcObject(raw);
  const { type, properties, required, additionalProperties, items } = schema;
  const keys = Object.keys(schema).filter((key) => key !== 'description' && key !== 'type');
  switch (type) {
    case 'object': {
      const fields = Object.entries(rpcObject(properties));
      size.properties += fields.length;
      for (const [name] of fields) size.nameBytes += Buffer.byteLength(name);
      return depth <= 10 && size.properties <= 5000 && size.nameBytes <= 120_000
        && keys.every((key) => key === 'properties' || key === 'required' || key === 'additionalProperties')
        && properties !== undefined && additionalProperties === false && Array.isArray(required) && required.length === fields.length
        && fields.every(([name, child]) => required.includes(name) && isSimpleStrictSchema(child, depth + 1, size));
    }
    case 'array':
      return depth <= 10 && keys.length === 1 && keys[0] === 'items' && isSimpleStrictSchema(items, depth + 1, size);
    case 'string':
    case 'number':
    case 'integer':
    case 'boolean':
    case 'null':
      return keys.length === 0;
    default:
      return false;
  }
}
