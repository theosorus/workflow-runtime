/**
 * OpenCode adapter, through @opencode-ai/sdk (D18). Read against the SDK
 * 1.19.6 (v2 client) and opencode 1.18.31, 2026-12-15.
 *
 * One executor holds one OpenCode server (started on first use, or given by
 * URL) and one event stream; each agent call is a new session of that
 * server, in the agent's working directory, with its own permission rules.
 */

import type { Agent, AssistantMessage, GlobalEvent, Part, PermissionRule } from '@opencode-ai/sdk/v2';
import { WorkflowError, errorInfo } from '../errors.js';
import { MAX_STRUCTURED_OUTPUT_FAILURES } from '../runtime/schema.js';
import { connectOpenCode, type ConnectOptions, type OpenCodeApi, type OpenCodeConnection, type OpenCodeMessage } from './opencode-api.js';
import type { PermissionGap } from './permissions.js';
import { allowList, denyList, isReadOnlyTool, READ_ONLY_TOOLS, resolveTool, type AbstractTool } from './tools.js';
import {
  addUsage,
  emptyUsage,
  type AgentError,
  type AgentPermissions,
  type AgentRequest,
  type AgentResult,
  type CallPlan,
  type CallPlanInput,
  type Executor,
  type ExecutorCapabilities,
  type ExecutorContext,
  type Usage,
} from './types.js';

export interface OpenCodeExecutorOptions extends ConnectOptions {
  /** Executor id. Default 'opencode'. */
  id?: string;
  /** OpenCode agent of the calls without agentType. Default: the server's default agent. */
  agent?: string;
  /** Interval of the completion check that backs up the event stream. Default 1000 ms. */
  pollMs?: number;
  /** Replaces the connection to OpenCode (tests). */
  connect?: () => Promise<OpenCodeConnection>;
}

export const OPENCODE_CAPABILITIES: ExecutorCapabilities = {
  // format json_schema: OpenCode makes the model call a StructuredOutput tool and retries.
  structuredOutput: 'native',
  // Session rules '*' deny then read-only tools allow: OpenCode removes the other tools.
  enforceReadOnly: true,
  toolLists: true,
  // message.updated events carry the tokens of each assistant message.
  streamingUsage: true,
  cancel: true,
  // OpenCode loads the user's own MCP servers and skills from its
  // configuration; the runtime cannot hand an agent servers or skills of its own yet.
  mcp: false,
  skills: false,
  // agentType names an OpenCode agent (build, plan, explore, or the user's own).
  agentType: true,
};

/**
 * Permission keys of the abstract tools. OpenCode checks 'edit' for the
 * edit, write and apply_patch tools. null: OpenCode has no such tool.
 */
const OPENCODE_KEYS: Record<AbstractTool, readonly string[] | null> = {
  read: ['read'],
  grep: ['grep'],
  glob: ['glob'],
  list: ['list'],
  webfetch: ['webfetch'],
  websearch: ['websearch'],
  edit: ['edit'],
  write: ['edit'],
  bash: ['bash'],
  task: ['task'],
  todo: ['todowrite'],
  skill: ['skill'],
  notebook: null,
};

/** Tools that wait for a person: no one answers during a workflow run. */
const NO_HUMAN_KEYS = ['question', 'plan_enter', 'plan_exit'];

/**
 * OpenCode's tool for format json_schema. It is added after the agent's
 * tools are resolved, then filtered by the session rules like the others
 * (opencode 1.18.31): a '*' deny would remove it and the model could never
 * answer. It only hands the answer back, so read-only agents keep it.
 */
const STRUCTURED_OUTPUT_TOOL = 'StructuredOutput';

export interface OpenCodePermissionPlan {
  /** '*' deny first, then only `grant` is allowed. */
  restrictive: boolean;
  grant: string[];
  deny: string[];
  gaps: PermissionGap[];
  readOnly: boolean;
}

/** Abstract permissions (D6) in OpenCode's permission keys. */
export function translateOpenCodePermissions(permissions: AgentPermissions): OpenCodePermissionPlan {
  const readOnly = permissions.mode === 'read-only';
  const allow = allowList(permissions.tools);
  const gaps: PermissionGap[] = [];
  const grant = new Set<string>();
  const refused: string[] = [];
  const unknown: string[] = [];
  const allowedEditLike: string[] = [];

  if (allow) {
    for (const name of allow) {
      const tool = resolveTool(name);
      if (tool.kind === 'abstract') {
        if (readOnly && !isReadOnlyTool(tool.tool)) {
          refused.push(name);
          continue;
        }
        const keys = OPENCODE_KEYS[tool.tool];
        if (keys === null) {
          unknown.push(name);
          continue;
        }
        if (tool.tool === 'edit' || tool.tool === 'write') allowedEditLike.push(tool.tool);
        for (const key of keys) grant.add(key);
      } else if (readOnly) {
        refused.push(name);
      } else {
        grant.add(name);
      }
    }
  } else if (readOnly) {
    for (const tool of READ_ONLY_TOOLS) for (const key of OPENCODE_KEYS[tool] ?? []) grant.add(key);
  }

  const deny = new Set<string>();
  const deniedEditLike: string[] = [];
  for (const name of denyList(permissions.tools)) {
    const tool = resolveTool(name);
    if (tool.kind === 'abstract') {
      if (tool.tool === 'edit' || tool.tool === 'write') deniedEditLike.push(tool.tool);
      for (const key of OPENCODE_KEYS[tool.tool] ?? []) deny.add(key);
    } else {
      deny.add(name);
    }
  }
  for (const key of deny) grant.delete(key);

  if (refused.length > 0) {
    gaps.push({
      kind: 'tool-lists',
      tools: refused,
      message: `not granted in read-only mode, these tools can write or are not known to be read-only: ${refused.join(', ')}`,
    });
  }
  if (unknown.length > 0) gaps.push({ kind: 'tool-lists', tools: unknown, message: `no OpenCode equivalent, not granted: ${unknown.join(', ')}` });
  if (allowedEditLike.length === 1 && grant.has('edit')) {
    gaps.push({
      kind: 'tool-lists',
      tools: allowedEditLike,
      message: `OpenCode grants edit, write and apply_patch together (permission 'edit'): allowing ${allowedEditLike[0]} allows all three`,
    });
  }
  if (deniedEditLike.length === 1) {
    gaps.push({
      kind: 'tool-lists',
      tools: deniedEditLike,
      message: `OpenCode denies edit, write and apply_patch together (permission 'edit'): denying ${deniedEditLike[0]} denies all three`,
    });
  }
  return { restrictive: readOnly || allow !== undefined, grant: [...grant], deny: [...deny], gaps, readOnly };
}

/**
 * Session permission rules. OpenCode evaluates the agent's rules then the
 * session's, and the last matching rule wins; a tool whose last matching
 * rule is a '*' deny is removed from the model's tools (read in the
 * opencode 1.18.31 bundle: Permission.evaluate, Permission.disabled).
 *
 * A restrictive plan denies '*', allows its tools (unless the agent itself
 * disables them: never wider than the agent), then repeats the agent's own
 * rules for those tools and for external_directory, so that their finer
 * rules (an .env file that asks) still apply.
 */
export function openCodeSessionRules(plan: OpenCodePermissionPlan, agentRules: PermissionRule[]): PermissionRule[] {
  const rules: PermissionRule[] = NO_HUMAN_KEYS.map((permission) => ({ permission, pattern: '*', action: 'deny' }));
  if (plan.restrictive) {
    rules.push({ permission: '*', pattern: '*', action: 'deny' });
    rules.push({ permission: STRUCTURED_OUTPUT_TOOL, pattern: '*', action: 'allow' });
    const granted = new Set<string>();
    for (const key of plan.grant) {
      if (disabledBy(agentRules, key)) continue;
      granted.add(key);
      rules.push({ permission: key, pattern: '*', action: 'allow' });
    }
    for (const rule of agentRules) {
      if (granted.has(rule.permission) || rule.permission === 'external_directory') rules.push({ ...rule });
    }
  }
  for (const key of plan.deny) rules.push({ permission: key, pattern: '*', action: 'deny' });
  return rules;
}

/** Same test as OpenCode's Permission.disabled for one permission key. */
function disabledBy(rules: PermissionRule[], key: string): boolean {
  let last: PermissionRule | undefined;
  for (const rule of rules) if (wildcardMatch(key, rule.permission)) last = rule;
  return last !== undefined && last.pattern === '*' && last.action === 'deny';
}

function wildcardMatch(text: string, pattern: string): boolean {
  const source = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${source}$`, 's').test(text);
}

/** "provider/model": the provider is everything before the first slash. */
export function parseOpenCodeModel(model: string): { providerID: string; modelID: string } | undefined {
  const slash = model.indexOf('/');
  if (slash <= 0 || slash === model.length - 1) return undefined;
  return { providerID: model.slice(0, slash), modelID: model.slice(slash + 1) };
}

export class OpenCodeExecutor implements Executor {
  readonly id: string;
  readonly protocolVersion = '1';
  readonly capabilities: ExecutorCapabilities = OPENCODE_CAPABILITIES;
  private readonly options: OpenCodeExecutorOptions;
  private hubPromise: Promise<OpenCodeHub> | undefined;

  constructor(options: OpenCodeExecutorOptions = {}) {
    this.options = options;
    this.id = options.id ?? 'opencode';
  }

  plan(input: CallPlanInput): CallPlan {
    if (input.model !== undefined && parseOpenCodeModel(input.model) === undefined) {
      throw new WorkflowError('CAPABILITY', `executor "${this.id}" expects model as "provider/model", got "${input.model}"`);
    }
    const plan = translateOpenCodePermissions(input.permissions);
    return { gaps: plan.gaps, readOnly: plan.readOnly };
  }

  async run(request: AgentRequest, ctx: ExecutorContext): Promise<AgentResult> {
    if (request.signal.aborted) return { status: 'error', error: { code: 'ABORTED', message: 'aborted' } };
    let hub: OpenCodeHub;
    try {
      hub = await this.hub();
    } catch (error) {
      return { status: 'error', error: { code: 'HARNESS', message: `cannot reach OpenCode: ${errorInfo(error).message}` } };
    }
    return hub.run(request, ctx, this.options.agent);
  }

  /** Stops the event stream and, if this executor started it, the server. */
  async close(): Promise<void> {
    const pending = this.hubPromise;
    this.hubPromise = undefined;
    if (!pending) return;
    try {
      await (await pending).close();
    } catch {
      // the server never started
    }
  }

  private hub(): Promise<OpenCodeHub> {
    if (!this.hubPromise) {
      const connect = this.options.connect ?? (() => connectOpenCode(this.options));
      const created = connect().then((connection) => OpenCodeHub.start(connection, this.options.pollMs ?? 1000));
      created.catch(() => {
        if (this.hubPromise === created) this.hubPromise = undefined;
      });
      this.hubPromise = created;
    }
    return this.hubPromise;
  }
}

/** The event stream of one server, dispatched to the agents watching their sessions. */
class OpenCodeHub {
  private readonly watchers = new Map<string, SessionWatcher>();
  private readonly stop = new AbortController();
  private readonly agentLists = new Map<string, Promise<Agent[]>>();
  private readonly defaultAgents = new Map<string, Promise<string | undefined>>();
  private readonly variantLists = new Map<string, Promise<Map<string, string[]>>>();
  private loop: Promise<void> = Promise.resolve();

  private constructor(
    private readonly connection: OpenCodeConnection,
    readonly pollMs: number,
  ) {}

  get api(): OpenCodeApi {
    return this.connection.api;
  }

  static async start(connection: OpenCodeConnection, pollMs: number): Promise<OpenCodeHub> {
    const hub = new OpenCodeHub(connection, pollMs);
    let connected!: () => void;
    const ready = new Promise<void>((resolve) => {
      connected = resolve;
    });
    hub.loop = hub.consume(connected);
    // The first event (server.connected) says the stream is open. Without
    // it, completion still comes from polling.
    await Promise.race([ready, delay(3000)]);
    return hub;
  }

  private async consume(connected: () => void): Promise<void> {
    try {
      for await (const event of this.api.events(this.stop.signal)) {
        connected();
        this.dispatch(event);
      }
    } catch {
      // stream closed or failed: the watchers fall back to polling
    } finally {
      connected();
    }
  }

  private dispatch(event: GlobalEvent): void {
    const payload = event.payload;
    if (payload.type === 'session.created') {
      const info = payload.properties.info;
      const parent = info.parentID === undefined ? undefined : this.watchers.get(info.parentID);
      if (parent) {
        parent.sessions.add(info.id);
        this.watchers.set(info.id, parent);
      }
      return;
    }
    // 'sync' payloads (replication events) carry no properties and repeat the bus events.
    if (!('properties' in payload) || payload.properties === null || typeof payload.properties !== 'object') return;
    const sessionID = (payload.properties as { sessionID?: unknown }).sessionID;
    if (typeof sessionID !== 'string') return;
    this.watchers.get(sessionID)?.onEvent(payload, sessionID);
  }

  agents(directory: string): Promise<Agent[]> {
    return cached(this.agentLists, directory, () => this.api.agents({ directory }));
  }

  defaultAgent(directory: string): Promise<string | undefined> {
    return cached(this.defaultAgents, directory, () => this.api.defaultAgent({ directory }));
  }

  /** "provider/model" → its variants (effort levels), for one directory. */
  variants(directory: string): Promise<Map<string, string[]>> {
    return cached(this.variantLists, directory, async () => {
      const { providers } = await this.api.providers({ directory });
      const out = new Map<string, string[]>();
      for (const provider of providers) {
        for (const [modelID, model] of Object.entries(provider.models)) out.set(`${provider.id}/${modelID}`, Object.keys(model.variants ?? {}));
      }
      return out;
    });
  }

  async run(request: AgentRequest, ctx: ExecutorContext, configuredAgent: string | undefined): Promise<AgentResult> {
    const aborted = { status: 'error', error: { code: 'ABORTED', message: 'aborted' } } as const;
    if (request.signal.aborted) return aborted;
    const directory = request.cwd;
    const plan = translateOpenCodePermissions(request.permissions);
    const model = request.model === undefined ? undefined : parseOpenCodeModel(request.model);
    if (request.model !== undefined && model === undefined) {
      return { status: 'error', error: { code: 'CAPABILITY', message: `OpenCode expects model as "provider/model", got "${request.model}"` } };
    }

    let agent: Agent;
    let variant: string | undefined;
    try {
      const name = request.agentType ?? configuredAgent ?? (await this.defaultAgent(directory)) ?? 'build';
      const found = (await this.agents(directory)).find((candidate) => candidate.name === name);
      if (!found) {
        const code = request.agentType === undefined ? 'HARNESS' : 'CAPABILITY';
        return { status: 'error', error: { code, message: `OpenCode has no agent "${name}" in ${directory}` } };
      }
      agent = found;
      variant = await this.effortVariant(request, model ?? agent.model, directory, ctx);
    } catch (error) {
      if (request.signal.aborted) return aborted;
      return { status: 'error', error: { code: 'HARNESS', message: `cannot read the OpenCode configuration: ${errorInfo(error).message}` } };
    }
    if (request.signal.aborted) return aborted;

    const watcher = new SessionWatcher(this, ctx, directory);
    try {
      const session = await this.api.createSession({
        directory,
        title: `dw ${ctx.runId} ${request.label}`.slice(0, 200),
        permission: openCodeSessionRules(plan, agent.permission),
      });
      if (request.signal.aborted) return aborted;
      watcher.root = session.id;
      watcher.sessions.add(session.id);
      this.watchers.set(session.id, watcher);
      await this.api.promptAsync({
        sessionID: session.id,
        directory,
        text: request.prompt,
        agent: agent.name,
        ...(model === undefined ? {} : { model }),
        ...(variant === undefined ? {} : { variant }),
        ...(request.schema === undefined
          ? {}
          : { format: { type: 'json_schema' as const, schema: request.schema, retryCount: MAX_STRUCTURED_OUTPUT_FAILURES - 1 } }),
      });
      const finished = await watcher.wait(request.signal);
      return await watcher.result(finished, request.signal.aborted);
    } catch (error) {
      if (watcher.root) {
        // The server may have accepted the prompt before its response failed.
        await this.api.abort({ sessionID: watcher.root, directory }).catch(() => undefined);
      }
      if (request.signal.aborted) return watcher.fallbackResult(aborted.error);
      return watcher.fallbackResult({ code: classifyRequestError(error), message: errorInfo(error).message });
    } finally {
      for (const id of watcher.sessions) {
        if (this.watchers.get(id) === watcher) this.watchers.delete(id);
      }
    }
  }

  private async effortVariant(
    request: AgentRequest,
    target: { providerID: string; modelID: string } | undefined,
    directory: string,
    ctx: ExecutorContext,
  ): Promise<string | undefined> {
    const effort = request.effort;
    if (effort === undefined) return undefined;
    const notice = (message: string) => ctx.onActivity({ kind: 'notice', level: 'warning', code: 'EFFORT_IGNORED', message });
    if (typeof effort === 'number') {
      notice(`integer effort ${effort} has no OpenCode equivalent; the default effort is used`);
      return undefined;
    }
    if (target === undefined) {
      notice(`effort "${effort}" not applied: the model OpenCode will pick is not known before the call (set agent({ model }))`);
      return undefined;
    }
    const key = `${target.providerID}/${target.modelID}`;
    const variants = (await this.variants(directory)).get(key) ?? [];
    if (variants.includes(effort)) return effort;
    notice(`effort "${effort}" is not a variant of ${key} (variants: ${variants.join(', ') || 'none'}); the default is used`);
    return undefined;
  }

  async close(): Promise<void> {
    this.stop.abort();
    try {
      await this.connection.close();
    } finally {
      await Promise.race([this.loop, delay(1000)]);
    }
  }
}

type Payload = GlobalEvent['payload'];

/** Wait outcome: the final messages, or nothing when the agent was aborted or never answered. */
interface Finished {
  messages?: OpenCodeMessage[];
  error?: AgentError;
}

/** Follows one agent's session (and the sessions it spawns) through events and polling. */
class SessionWatcher {
  root = '';
  readonly sessions = new Set<string>();
  private readonly usageByMessage = new Map<string, Usage>();
  /** Assistant messages of the root session, as the events announced them. */
  private readonly rootAssistants = new Set<string>();
  private readonly reported = new Set<string>();
  private readonly toolNames = new Map<string, string>();
  private sessionError: unknown;
  private wake: (() => void) | undefined;

  constructor(
    private readonly hub: OpenCodeHub,
    private readonly ctx: ExecutorContext,
    private readonly directory: string,
  ) {}

  onEvent(payload: Payload, sessionID: string): void {
    const parent = sessionID === this.root ? {} : { parent: sessionID };
    switch (payload.type) {
      case 'message.updated': {
        const info = payload.properties.info;
        if (info.role !== 'assistant') return;
        if (sessionID === this.root) this.rootAssistants.add(info.id);
        this.usageByMessage.set(info.id, assistantUsage(info));
        this.ctx.onUsage(this.streamedUsage());
        return;
      }
      case 'message.part.updated':
        this.onPart(payload.properties.part, parent);
        return;
      case 'session.status': {
        const status = payload.properties.status;
        if (status.type === 'retry') {
          this.ctx.onActivity({ kind: 'notice', level: 'warning', code: 'API_RETRY', message: `OpenCode retry ${status.attempt}: ${status.message}` });
        } else if (status.type === 'idle' && sessionID === this.root) {
          this.wake?.();
        }
        return;
      }
      case 'session.idle':
        if (sessionID === this.root) this.wake?.();
        return;
      case 'session.error':
        if (sessionID === this.root) this.sessionError = payload.properties.error;
        return;
      case 'permission.asked': {
        const p = payload.properties;
        this.refuse(p.id, sessionID, false, `${p.permission} ${p.patterns.join(' ')}`);
        return;
      }
      case 'permission.v2.asked': {
        const p = payload.properties;
        this.refuse(p.id, sessionID, true, `${p.action} ${p.resources.join(' ')}`);
        return;
      }
      case 'question.asked':
        this.hub.api.rejectQuestion({ requestID: payload.properties.id, directory: this.directory }).catch(() => undefined);
        this.ctx.onActivity({ kind: 'notice', level: 'warning', code: 'QUESTION_REJECTED', message: 'the agent asked a question; no one answers during a workflow run' });
        return;
      default:
        return;
    }
  }

  private refuse(requestID: string, sessionID: string, v2: boolean, what: string): void {
    const message = 'denied by the workflow runtime: no one can approve a permission request during a run';
    this.hub.api.rejectPermission({ requestID, sessionID, directory: this.directory, v2, message }).catch(() => undefined);
    this.ctx.onActivity({ kind: 'notice', level: 'warning', code: 'PERMISSION_REJECTED', message: `permission request refused: ${what}` });
  }

  private onPart(part: Part, parent: { parent?: string }): void {
    if (part.type === 'text') {
      if (part.time?.end === undefined || part.synthetic === true || part.ignored === true || part.text.trim() === '') return;
      if (this.once(`text:${part.id}`)) this.ctx.onActivity({ kind: 'text', text: part.text, ...parent });
    } else if (part.type === 'tool') {
      const state = part.state;
      if (state.status === 'pending') return;
      this.toolNames.set(part.callID, part.tool);
      if (this.once(`call:${part.callID}`)) this.ctx.onActivity({ kind: 'tool-call', id: part.callID, tool: part.tool, input: state.input, ...parent });
      if (state.status === 'completed' && this.once(`result:${part.callID}`)) {
        this.ctx.onActivity({ kind: 'tool-result', id: part.callID, tool: part.tool, ok: true, output: state.output, ...parent });
      } else if (state.status === 'error' && this.once(`result:${part.callID}`)) {
        this.ctx.onActivity({ kind: 'tool-result', id: part.callID, tool: part.tool, ok: false, output: state.error, ...parent });
      }
    } else if (part.type === 'retry') {
      if (this.once(`retry:${part.id}`)) {
        this.ctx.onActivity({ kind: 'notice', level: 'warning', code: 'API_RETRY', message: `provider error, attempt ${part.attempt}: ${part.error.data.message}` });
      }
    }
  }

  private once(key: string): boolean {
    if (this.reported.has(key)) return false;
    this.reported.add(key);
    return true;
  }

  private streamedUsage(): Usage {
    const total = emptyUsage();
    for (const usage of this.usageByMessage.values()) addUsage(total, usage);
    return total;
  }

  /**
   * Done when the root session is not busy and its last message is a
   * completed assistant message. Events wake the check early; polling
   * covers a stream that dropped. A session that stays idle without an
   * answer ends with its error, or as a harness failure.
   */
  async wait(signal: AbortSignal): Promise<Finished> {
    let idleChecks = 0;
    let abortedAt: number | undefined;
    for (;;) {
      if (signal.aborted && abortedAt === undefined) {
        abortedAt = Date.now();
        this.hub.api.abort({ sessionID: this.root, directory: this.directory }).catch(() => undefined);
      }
      // After an abort, a short grace period to collect what the agent spent.
      if (abortedAt !== undefined && Date.now() - abortedAt > 5000) return {};
      await this.sleep(this.hub.pollMs, abortedAt === undefined ? signal : undefined);
      let busy: boolean;
      try {
        const status = (await this.hub.api.status({ directory: this.directory }))[this.root];
        busy = status !== undefined && status.type !== 'idle';
      } catch {
        busy = false;
      }
      if (busy) {
        idleChecks = 0;
        continue;
      }
      let messages: OpenCodeMessage[];
      try {
        messages = await this.readSession();
      } catch (error) {
        if (++idleChecks >= 10) return { error: { code: 'HARNESS', message: `cannot read the session: ${errorInfo(error).message}` } };
        continue;
      }
      const last = messages.at(-1)?.info;
      if (last?.role === 'assistant' && last.time.completed !== undefined) return { messages };
      idleChecks++;
      if (this.sessionError !== undefined && idleChecks >= 3) return { messages, error: openCodeError(this.sessionError) };
      if (abortedAt !== undefined) return { messages };
      if (idleChecks >= 30) return { messages, error: { code: 'HARNESS', message: 'the OpenCode session went idle without answering' } };
    }
  }

  /**
   * Messages of the root session. opencode 1.18.31 cannot list a session
   * whose user message carries a json_schema format (it fails to encode
   * its own response: "Expected OutputFormatJsonSchema"); the assistant
   * messages the events announced are then read one by one.
   */
  private async readSession(): Promise<OpenCodeMessage[]> {
    const api = this.hub.api;
    try {
      return await api.messages({ sessionID: this.root, directory: this.directory });
    } catch (error) {
      if (this.rootAssistants.size === 0) throw error;
      const ids = [...this.rootAssistants].sort();
      const out: OpenCodeMessage[] = [];
      for (const messageID of ids) out.push(await api.message({ sessionID: this.root, messageID, directory: this.directory }));
      return out;
    }
  }

  private sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        this.wake = undefined;
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.wake = done;
      signal?.addEventListener('abort', done, { once: true });
    });
  }

  async result(finished: Finished, aborted: boolean): Promise<AgentResult> {
    const messages = finished.messages ?? [];
    const assistants = messages.map((m) => m.info).filter((info): info is AssistantMessage => info.role === 'assistant');
    const usage = emptyUsage();
    for (const info of assistants) addUsage(usage, assistantUsage(info));
    addUsage(usage, await this.childrenUsage());
    if (assistants.length === 0) addUsage(usage, this.streamedUsage());

    const last = assistants.at(-1);
    const lastParts = messages.at(-1)?.info.role === 'assistant' ? (messages.at(-1)?.parts ?? []) : [];
    const base: Pick<AgentResult, 'usage' | 'model' | 'session'> = {
      usage,
      session: this.root,
      ...(last === undefined ? {} : { model: `${last.providerID}/${last.modelID}` }),
    };
    if (aborted) return { status: 'error', error: { code: 'ABORTED', message: 'aborted' }, ...base };
    if (finished.error) return { status: 'error', error: finished.error, ...base };
    if (!last) return { status: 'error', error: { code: 'HARNESS', message: 'OpenCode ended without an answer' }, ...base };
    if (last.error !== undefined) return { status: 'error', error: openCodeError(last.error), ...base };
    const text = lastParts
      .filter((part): part is Extract<Part, { type: 'text' }> => part.type === 'text' && part.synthetic !== true && part.ignored !== true)
      .map((part) => part.text)
      .join('\n\n');
    return { status: 'ok', text, ...(last.structured === undefined ? {} : { structured: last.structured }), ...base };
  }

  /** Error result with what the events counted, when the final messages cannot be read. */
  fallbackResult(error: AgentError): AgentResult {
    return { status: 'error', error, usage: this.streamedUsage(), ...(this.root === '' ? {} : { session: this.root }) };
  }

  /** Subagent sessions (task tool) spend tokens too; their messages are not in the root session. */
  private async childrenUsage(): Promise<Usage> {
    const total = emptyUsage();
    const visit = async (sessionID: string, depth: number): Promise<void> => {
      if (depth > 3) return;
      let children;
      try {
        children = await this.hub.api.children({ sessionID, directory: this.directory });
      } catch {
        return;
      }
      for (const child of children) {
        try {
          for (const m of await this.hub.api.messages({ sessionID: child.id, directory: this.directory })) {
            if (m.info.role === 'assistant') addUsage(total, assistantUsage(m.info));
          }
        } catch {
          // a child that cannot be read only loses its usage
        }
        await visit(child.id, depth + 1);
      }
    };
    await visit(this.root, 1);
    return total;
  }
}

/** OpenCode keeps reasoning tokens apart from output tokens: the budget counts both. */
function assistantUsage(info: AssistantMessage): Usage {
  const t = info.tokens;
  return {
    input: num(t.input),
    output: num(t.output) + num(t.reasoning),
    cacheRead: num(t.cache.read),
    cacheWrite: num(t.cache.write),
    ...(Number.isFinite(info.cost) ? { costUsd: info.cost } : {}),
  };
}

/** AssistantMessage.error and session.error, in the executor's error codes. */
export function openCodeError(raw: unknown): AgentError {
  const error = (raw ?? {}) as { name?: unknown; data?: Record<string, unknown> };
  const data = error.data ?? {};
  const message = typeof data['message'] === 'string' && data['message'] !== '' ? data['message'] : String(error.name ?? 'OpenCode error');
  switch (error.name) {
    case 'ProviderAuthError':
      return { code: 'AUTH', message };
    case 'MessageAbortedError':
      return { code: 'ABORTED', message };
    case 'StructuredOutputError':
      return { code: 'STRUCTURED_OUTPUT', message };
    case 'ContextOverflowError':
      return { code: 'CONTEXT', message };
    case 'ContentFilterError':
      return { code: 'CONTENT_FILTER', message };
    case 'MessageOutputLengthError':
      return { code: 'OUTPUT_LENGTH', message };
    case 'APIError': {
      const status = typeof data['statusCode'] === 'number' ? data['statusCode'] : undefined;
      const retryable = data['isRetryable'] === true;
      if (status === 429) {
        const resetsAt = retryAfter(data['responseHeaders']);
        return { code: 'USAGE_LIMIT', message, retryable: true, ...(resetsAt === undefined ? {} : { resetsAt }) };
      }
      if (status === 401 || status === 403) return { code: 'AUTH', message };
      if (status === 402) return { code: 'BILLING', message };
      if (status === 404) return { code: 'MODEL', message };
      if (status !== undefined && status >= 500) return { code: 'PROVIDER', message, retryable: true };
      return { code: 'AGENT_ERROR', message, ...(retryable ? { retryable } : {}) };
    }
    default:
      return /model.*not found|not found.*model/i.test(message) ? { code: 'MODEL', message } : { code: 'AGENT_ERROR', message };
  }
}

/** Retry-After in seconds or as an HTTP date, as a time in ms since the epoch. */
function retryAfter(headers: unknown): number | undefined {
  if (headers === null || typeof headers !== 'object') return undefined;
  const entry = Object.entries(headers as Record<string, unknown>).find(([key]) => key.toLowerCase() === 'retry-after');
  const value = entry?.[1];
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Date.now() + seconds * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? date : undefined;
}

/** A failed HTTP call to the server: 4xx is a refused request, anything else the harness. */
function classifyRequestError(error: unknown): string {
  const status = ((error as { cause?: { status?: unknown } } | null)?.cause?.status ?? undefined) as unknown;
  if (status === 404 || status === 400) return 'AGENT_ERROR';
  return 'HARNESS';
}

function cached<T>(map: Map<string, Promise<T>>, key: string, load: () => Promise<T>): Promise<T> {
  let entry = map.get(key);
  if (!entry) {
    entry = load();
    entry.catch(() => map.delete(key));
    map.set(key, entry);
  }
  return entry;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref?.());
}

function num(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}
