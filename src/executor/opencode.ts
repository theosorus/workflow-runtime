/**
 * OpenCode adapter, through @opencode-ai/sdk (D18). Read against the SDK
 * 1.19.6 (v2 client) and opencode 1.18.31, 2026-12-15.
 *
 * One executor holds one OpenCode server (started on first use, or given by
 * URL) and one event stream; each agent call is a new session of that
 * server, in the agent's working directory, with its own permission rules.
 */

import { setTimeout as sleep } from 'node:timers/promises';
import type { Agent, AssistantMessage, GlobalEvent, Part, PermissionRule } from '@opencode-ai/sdk/v2/client';
import { WorkflowError, errorInfo } from '../errors.js';
import { MAX_STRUCTURED_OUTPUT_FAILURES } from '../runtime/schema.js';
import {
  connectOpenCode,
  openCodeHttpStatus,
  type ConnectOptions,
  type OpenCodeApi,
  type OpenCodeConnection,
  type OpenCodeMessage,
  type OpenCodePendingRequest,
} from './opencode-api.js';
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
  /** Deadline for each query to the OpenCode server. Default 10 s. */
  requestTimeoutMs?: number;
  /** Total time to confirm a submitted session has stopped. Default 5 s. */
  stopTimeoutMs?: number;
  /** Replaces the connection to OpenCode (tests). */
  connect?: () => Promise<OpenCodeConnection>;
}

export const OPENCODE_CAPABILITIES: ExecutorCapabilities = {
  // format json_schema: OpenCode makes the model call a StructuredOutput tool and retries.
  structuredOutput: 'native',
  // Session rules restrict model tools. Inherited plugins run in the server.
  enforceReadOnly: false,
  toolLists: true,
  // message.updated events carry the tokens of each assistant message.
  streamingUsage: true,
  cancel: true,
  mcp: true,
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
  /** The tool rules restrict the model to readers. Plugins are outside these rules. */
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
      message: `Outils refusés en lecture seule car ils peuvent écrire ou n’offrent aucune garantie · ${refused.join(', ')}`, messageKey: 'permission.toolsRefusedReadOnly', params: { tools: refused.join(', ') }, origin: 'runtime',
    });
  }
  if (unknown.length > 0) gaps.push({ kind: 'tool-lists', tools: unknown, message: `Outils refusés faute d’équivalent dans OpenCode · ${unknown.join(', ')}`, messageKey: 'permission.toolsWithoutEquivalent', params: { harness: 'OpenCode', tools: unknown.join(', ') }, origin: 'runtime' });
  if (allowedEditLike.length === 1 && grant.has('edit')) {
    gaps.push({
      kind: 'tool-lists',
      tools: allowedEditLike,
      message: `Dans OpenCode, autoriser ${allowedEditLike[0]} autorise ensemble edit, write et apply_patch.`, messageKey: 'harness.opencode.allowEditLike', params: { tool: allowedEditLike[0] ?? '' }, origin: 'runtime',
    });
  }
  if (deniedEditLike.length === 1) {
    gaps.push({
      kind: 'tool-lists',
      tools: deniedEditLike,
      message: `Dans OpenCode, interdire ${deniedEditLike[0]} interdit ensemble edit, write et apply_patch.`, messageKey: 'harness.opencode.denyEditLike', params: { tool: deniedEditLike[0] ?? '' }, origin: 'runtime',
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
 *
 * Nobody can answer during a run, so "ask" becomes "deny". A refused request
 * ends the whole turn without an answer (SessionProcessor.failToolCall sets
 * `blocked` on RejectedError), while a denied call is an error the agent reads
 * and works around. Read in the opencode 1.18.31 bundle on 2026-12-17.
 */
export function openCodeSessionRules(plan: OpenCodePermissionPlan, inherited: PermissionRule[]): PermissionRule[] {
  const agentRules = inherited.map((rule): PermissionRule => rule.action === 'ask' ? { ...rule, action: 'deny' } : rule);
  // Without a restriction, the agent's rules are repeated only when one of them changed.
  const rules: PermissionRule[] = !plan.restrictive && inherited.some((rule) => rule.action === 'ask') ? [...agentRules] : [];
  rules.push(...NO_HUMAN_KEYS.map((permission): PermissionRule => ({ permission, pattern: '*', action: 'deny' })));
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
      if (rule.permission === '*' && rule.pattern === '*' && rule.action === 'allow') continue;
      for (const permission of granted) {
        if (wildcardMatch(permission, rule.permission)) rules.push({ ...rule, permission });
      }
      if (!granted.has('external_directory') && (rule.permission === 'external_directory' ||
        (rule.action !== 'allow' && wildcardMatch('external_directory', rule.permission)))) {
        rules.push({ ...rule, permission: 'external_directory' });
      }
    }
  }
  for (const key of plan.deny) rules.push({ permission: key, pattern: '*', action: 'deny' });
  return rules;
}

/** Tools the plan leaves available but that the agent's configuration submits to an approval. */
export function openCodeApprovalTools(plan: OpenCodePermissionPlan, agentRules: PermissionRule[]): string[] {
  const names = new Set(agentRules.filter((rule) => rule.action === 'ask' && rule.pattern === '*').map((rule) => rule.permission));
  return [...names].filter((name) => {
    // Both guard a situation, not a tool: a denied call says enough.
    if (name === 'external_directory' || name === 'doom_loop' || plan.deny.includes(name)) return false;
    if (plan.restrictive && !plan.grant.some((key) => wildcardMatch(key, name))) return false;
    return agentRules.findLast((rule) => rule.pattern === '*' && wildcardMatch(name, rule.permission))?.action === 'ask';
  });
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
  readonly protocolVersion = '4';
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
    if (plan.readOnly) {
      plan.gaps.push({
        kind: 'read-only',
        message: 'OpenCode limite les outils de l’agent. Les extensions héritées peuvent encore écrire. Le journal en tient compte à la reprise.', messageKey: 'harness.opencode.readOnlyLimit', origin: 'runtime',
      });
    }
    if (input.allowedModels !== undefined && plan.grant.includes('task')) {
      plan.gaps.push({
        kind: 'tool-lists',
        tools: ['task'],
        message: 'La liste des modèles autorisés désactive la délégation dans OpenCode, car les sous-agents choisissent leur propre modèle.', messageKey: 'harness.opencode.taskDisabled', origin: 'runtime',
      });
    }
    if (input.mcpServers !== undefined) {
      plan.gaps.push({
        kind: 'mcp',
        message: 'OpenCode masque les outils MCP hors sélection. Des serveurs hérités peuvent être connectés par le harnais.', messageKey: 'harness.opencode.mcpHidden', origin: 'runtime',
      });
    }
    return { gaps: plan.gaps, readOnly: false };
  }

  async run(request: AgentRequest, ctx: ExecutorContext): Promise<AgentResult> {
    if (request.signal.aborted) return { status: 'error', error: { code: 'ABORTED', message: 'aborted' } };
    let hub: OpenCodeHub;
    try {
      hub = await deadline(() => this.hub(), this.options.startTimeoutMs ?? 25_000, request.signal);
    } catch (error) {
      if (request.signal.aborted) return cancelled();
      return { status: 'error', error: { code: 'HARNESS', message: `cannot reach OpenCode: ${errorInfo(error).message}` } };
    }
    return hub.run(request, ctx, this.options.agent);
  }

  /** Stops the event stream and, if this executor started it, the server. */
  async close(): Promise<void> {
    const pending = this.hubPromise;
    this.hubPromise = undefined;
    if (!pending) return;
    const closing = pending.then((hub) => hub.close());
    await deadline(() => closing, this.options.startTimeoutMs ?? 25_000).catch(() => undefined);
  }

  private hub(): Promise<OpenCodeHub> {
    if (!this.hubPromise) {
      const connect = this.options.connect ?? (() => connectOpenCode(this.options));
      const created = connect().then((connection) => OpenCodeHub.start(connection, this.options));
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
  private readonly agentLists = new Map<string, CacheEntry<Agent[]>>();
  private readonly defaultAgents = new Map<string, CacheEntry<string | undefined>>();
  private readonly mcpNames = new Map<string, CacheEntry<string[]>>();
  private readonly variantLists = new Map<string, CacheEntry<Map<string, string[]>>>();
  private loop: Promise<void> = Promise.resolve();

  private constructor(
    private readonly connection: OpenCodeConnection,
    readonly pollMs: number,
    private readonly requestTimeoutMs: number,
    readonly stopTimeoutMs: number,
  ) {}

  get api(): OpenCodeApi {
    return this.connection.api;
  }

  static async start(connection: OpenCodeConnection, options: OpenCodeExecutorOptions): Promise<OpenCodeHub> {
    const hub = new OpenCodeHub(connection, options.pollMs ?? 1000, options.requestTimeoutMs ?? 10_000, options.stopTimeoutMs ?? 5_000);
    let connected!: () => void;
    const ready = new Promise<void>((resolve) => { connected = resolve; });
    hub.loop = hub.consume(connected);
    // The first event (server.connected) says the stream is open. Without
    // it, completion still comes from polling.
    await deadline(() => ready, 3_000).catch(() => undefined);
    return hub;
  }

  private async consume(connected: () => void): Promise<void> {
    while (!this.stop.signal.aborted) {
      try {
        for await (const event of this.api.events(this.stop.signal)) {
          connected();
          this.dispatch(event);
        }
      } catch {
        // Polling backs up the connection while it is being re-established.
      } finally {
        connected();
      }
      await sleep(250, undefined, { signal: this.stop.signal, ref: false }).catch(() => undefined);
    }
  }

  private dispatch(event: GlobalEvent): void {
    const payload = event.payload;
    if (payload.type === 'project.updated' || payload.type === 'server.instance.disposed' || payload.type === 'server.connected') {
      this.agentLists.clear();
      this.defaultAgents.clear();
      this.mcpNames.clear();
      this.variantLists.clear();
    }
    if (payload.type === 'session.created') {
      const info = payload.properties.info;
      const parent = info.parentID === undefined ? undefined : this.watchers.get(info.parentID);
      if (parent) this.track(parent, info.id);
      return;
    }
    // 'sync' payloads (replication events) carry no properties and repeat the bus events.
    if (!('properties' in payload) || payload.properties === null || typeof payload.properties !== 'object') return;
    const sessionID = (payload.properties as { sessionID?: unknown }).sessionID;
    if (typeof sessionID !== 'string') return;
    this.watchers.get(sessionID)?.onEvent(payload, sessionID);
  }

  track(watcher: SessionWatcher, sessionID: string): void {
    watcher.sessions.add(sessionID);
    this.watchers.set(sessionID, watcher);
  }

  request<T>(operation: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    return deadline(operation, this.requestTimeoutMs, signal === undefined ? this.stop.signal : AbortSignal.any([this.stop.signal, signal]));
  }

  private config<T>(
    cache: Map<string, CacheEntry<T>>,
    key: string,
    load: (signal: AbortSignal) => Promise<T>,
    signal: AbortSignal,
  ): Promise<T> {
    // An individual caller cancelling must not cancel another agent's
    // shared settings lookup.
    return deadline(() => cached(cache, key, () => this.request(load)), this.requestTimeoutMs, signal);
  }

  /** "provider/model" → its variants (effort levels), for one directory. */
  variants(cacheKey: string, request: AgentRequest): Promise<Map<string, string[]>> {
    return this.config(this.variantLists, cacheKey, async (signal) => {
      const { providers } = await this.api.providers({ directory: request.cwd }, signal);
      const out = new Map<string, string[]>();
      for (const provider of providers) {
        for (const [modelID, model] of Object.entries(provider.models)) out.set(`${provider.id}/${modelID}`, Object.keys(model.variants ?? {}));
      }
      return out;
    }, request.signal);
  }

  async run(request: AgentRequest, ctx: ExecutorContext, configuredAgent: string | undefined): Promise<AgentResult> {
    if (request.signal.aborted) return cancelled();
    const directory = request.cwd;
    const cacheKey = JSON.stringify([ctx.runId, directory]);
    const plan = translateOpenCodePermissions(request.permissions);
    const model = request.model === undefined ? undefined : parseOpenCodeModel(request.model);
    if (request.model !== undefined && model === undefined) {
      return { status: 'error', error: { code: 'CAPABILITY', message: `OpenCode expects model as "provider/model", got "${request.model}"` } };
    }

    let agent: Agent;
    let variant: string | undefined;
    try {
      const name = request.agentType ?? configuredAgent ?? (await this.config(
        this.defaultAgents, cacheKey, (signal) => this.api.defaultAgent({ directory }, signal), request.signal,
      )) ?? 'build';
      const candidates = await this.config(this.agentLists, cacheKey, (signal) => this.api.agents({ directory }, signal), request.signal);
      const found = candidates.find((candidate) => candidate.name === name);
      if (!found) {
        const code = request.agentType === undefined ? 'HARNESS' : 'CAPABILITY';
        return { status: 'error', error: { code, message: `OpenCode has no agent "${name}" in ${directory}` } };
      }
      agent = found;
      variant = await this.effortVariant(request, model ?? agent.model, cacheKey, ctx);
    } catch (error) {
      if (request.signal.aborted) return cancelled();
      return { status: 'error', error: { code: classifyRequestError(error), message: `cannot read the OpenCode configuration: ${errorInfo(error).message}` } };
    }
    if (request.signal.aborted) return cancelled();

    const watcher = new SessionWatcher(this, ctx, directory);
    let attemptedPrompt = false;
    let acceptedPrompt = false;
    let completedSession = false;
    let stopping: Promise<boolean> | undefined;
    const stop = () => stopping ??= watcher.stop();
    const onAbort = () => {
      if (attemptedPrompt && !completedSession) void stop();
    };
    try {
      const permission = openCodeSessionRules(plan, agent.permission);
      const approvals = openCodeApprovalTools(plan, agent.permission);
      if (approvals.length > 0) ctx.onActivity({
        kind: 'notice', level: 'warning', code: 'APPROVAL_DENIED',
        message: `OpenCode demande une approbation pour ${approvals.join(', ')}. Personne ne peut répondre pendant un run : refusé.`, messageKey: 'harness.opencode.approvalDenied', params: { tools: approvals.join(', ') }, origin: 'runtime',
      });
      if (request.allowedModels !== undefined) permission.push({ permission: 'task', pattern: '*', action: 'deny' });
      if (request.mcpServers !== undefined) {
        const list = this.api.mcpNames;
        if (!list) return { status: 'error', error: { code: 'CAPABILITY', message: 'Impossible de vérifier la sélection MCP dans OpenCode.', messageKey: 'harness.opencode.mcpUnverifiable', origin: 'runtime' } };
        const names = await this.config(this.mcpNames, cacheKey, (signal) => list({ directory }, signal), request.signal);
        const selected = new Set(Object.keys(request.mcpServers));
        if ([...selected].some((name) => !names.includes(name))) {
          return { status: 'error', error: { code: 'CAPABILITY', message: 'OpenCode n’a pas chargé tous les serveurs MCP sélectionnés.', messageKey: 'harness.opencode.mcpNotLoaded', origin: 'runtime' } };
        }
        for (const name of names) {
          if (!selected.has(name)) permission.push({ permission: `${name.replace(/[^\w-]/g, '_')}_*`, pattern: '*', action: 'deny' });
        }
      }
      const session = await this.request((signal) => this.api.createSession({
        directory,
        title: `dw ${ctx.runId} ${request.label}`.slice(0, 200),
        permission,
      }, signal), request.signal);
      if (request.signal.aborted) return cancelled();
      watcher.root = session.id;
      this.track(watcher, session.id);
      request.signal.addEventListener('abort', onAbort, { once: true });
      await this.request((signal) => {
        attemptedPrompt = true;
        return this.api.promptAsync({
          sessionID: session.id,
          directory,
          text: request.prompt,
          agent: agent.name,
          ...(model === undefined ? {} : { model }),
          ...(variant === undefined ? {} : { variant }),
          ...(request.schema === undefined
            ? {}
            : { format: { type: 'json_schema' as const, schema: request.schema, retryCount: MAX_STRUCTURED_OUTPUT_FAILURES - 1 } }),
        }, signal);
      }, request.signal);
      acceptedPrompt = true;
      const finished = await watcher.wait(request.signal);
      completedSession = true;
      const result = await watcher.result(finished, request.signal);
      request.signal.throwIfAborted();
      return result;
    } catch (error) {
      const status = openCodeHttpStatus(error);
      const rejected = !acceptedPrompt && (status === 400 || status === 401 || status === 403 || status === 404);
      if (attemptedPrompt && !rejected && !completedSession) {
        const confirmed = await stop();
        // A lost submission response does not prove that the prompt was ever
        // admitted. A successful abort could have happened before admission.
        if (!acceptedPrompt || !confirmed) {
          return watcher.fallbackResult({
            code: 'STOP_UNCONFIRMED',
            message: 'OpenCode did not confirm the final state of the session; inspect it before replaying side effects',
          });
        }
      }
      if (request.signal.aborted) return watcher.fallbackResult(cancelled().error);
      return watcher.fallbackResult({ code: classifyRequestError(error), message: errorInfo(error).message });
    } finally {
      request.signal.removeEventListener('abort', onAbort);
      for (const id of watcher.sessions) {
        if (this.watchers.get(id) === watcher) this.watchers.delete(id);
      }
    }
  }

  private async effortVariant(
    request: AgentRequest,
    target: { providerID: string; modelID: string } | undefined,
    cacheKey: string,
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
    const variants = (await this.variants(cacheKey, request)).get(key) ?? [];
    if (variants.includes(effort)) return effort;
    notice(`effort "${effort}" is not a variant of ${key} (variants: ${variants.join(', ') || 'none'}); the default is used`);
    return undefined;
  }

  async close(): Promise<void> {
    this.stop.abort();
    try {
      await this.connection.close();
    } finally {
      await deadline(() => this.loop, 1000).catch(() => undefined);
    }
  }
}

type Payload = GlobalEvent['payload'];

/** Wait outcome: the final messages, or nothing when the agent was aborted or never answered. */
interface Finished {
  messages: OpenCodeMessage[];
  error?: AgentError;
}

/** Follows one agent's session (and the sessions it spawns) through events and polling. */
class SessionWatcher {
  root = '';
  readonly sessions = new Set<string>();
  private readonly usageByMessage = new Map<string, { usage: Usage; completed: boolean; model: string }>();
  private readonly reported = new Set<string>();
  private readonly pendingReplies = new Set<string>();
  private readonly completedReplies = new Set<string>();
  private nextApprovalCheck = 0;
  private sessionError: unknown;
  private refusedPermission = false;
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
        this.recordUsage(sessionID, info);
        this.ctx.onUsage(this.streamedUsage());
        return;
      }
      case 'message.part.updated':
        this.onPart(payload.properties.part, parent);
        return;
      case 'session.status': {
        const status = payload.properties.status;
        if (status.type === 'retry') {
          this.ctx.onActivity({ kind: 'notice', level: 'warning', code: 'API_RETRY', message: `OpenCode retry ${status.attempt}: ${withoutFetchHint(status.message)}` });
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
        this.refuse({ id: payload.properties.id, sessionID, kind: 'permission', v2: false });
        return;
      }
      case 'permission.v2.asked': {
        this.refuse({ id: payload.properties.id, sessionID, kind: 'permission', v2: true });
        return;
      }
      case 'question.asked':
      case 'question.v2.asked':
        this.refuse({ id: payload.properties.id, sessionID, kind: 'question', v2: payload.type === 'question.v2.asked' });
        return;
      default:
        return;
    }
  }

  private refuse(request: OpenCodePendingRequest): void {
    const { id: requestID, sessionID, kind, v2 } = request;
    if (!this.sessions.has(sessionID)) return;
    const key = JSON.stringify([sessionID, kind, requestID]);
    if (this.completedReplies.has(key) || this.pendingReplies.has(key)) return;
    this.pendingReplies.add(key);
    const directory = this.directory;
    const message = 'the workflow runtime runs without interactive approvals';
    this.hub.request((signal) => kind === 'permission'
      ? this.hub.api.rejectPermission({ requestID, sessionID, directory, v2, message }, signal)
      : this.hub.api.rejectQuestion({ requestID, sessionID, directory, v2 }, signal))
      .then(() => {
        this.completedReplies.add(key);
        if (kind === 'permission') this.refusedPermission = true;
        this.ctx.onActivity({
          kind: 'notice',
          level: 'warning',
          code: kind === 'permission' ? 'PERMISSION_REJECTED' : 'QUESTION_REJECTED',
          message,
        });
      }, () => {
        if (this.once(`reply-failed:${key}`)) this.ctx.onActivity({
          kind: 'notice', level: 'warning', code: 'APPROVAL_REPLY_FAILED',
          message: 'OpenCode did not confirm the refusal of an interactive request',
        });
      })
      .finally(() => { this.pendingReplies.delete(key); })
      .catch(() => undefined);
  }

  private async reconcileApprovals(signal: AbortSignal): Promise<void> {
    const { api } = this.hub;
    const pendingRequests = api.pendingRequests?.bind(api);
    if (!pendingRequests || Date.now() < this.nextApprovalCheck) return;
    this.nextApprovalCheck = Date.now() + 1_000;
    await this.discoverSessions(signal).catch(() => undefined);
    const requests = await this.hub.request((requestSignal) =>
      pendingRequests({ directory: this.directory, sessionIDs: [...this.sessions] }, requestSignal), signal).catch(() => []);
    if (!signal.aborted) for (const request of requests) this.refuse(request);
  }

  private onPart(part: Part, parent: { parent?: string }): void {
    if (part.type === 'text') {
      if (part.time?.end === undefined || part.synthetic === true || part.ignored === true || part.text.trim() === '') return;
      if (this.once(`text:${part.id}`)) this.ctx.onActivity({ kind: 'text', text: part.text, ...parent });
    } else if (part.type === 'tool') {
      const state = part.state;
      if (state.status === 'pending') return;
      if (this.once(`call:${part.callID}`)) this.ctx.onActivity({ kind: 'tool-call', id: part.callID, tool: part.tool, input: state.input, ...parent });
      if (state.status === 'completed' && this.once(`result:${part.callID}`)) {
        this.ctx.onActivity({ kind: 'tool-result', id: part.callID, tool: part.tool, ok: true, output: state.output, ...parent });
      } else if (state.status === 'error' && this.once(`result:${part.callID}`)) {
        this.ctx.onActivity({ kind: 'tool-result', id: part.callID, tool: part.tool, ok: false, output: state.error, ...parent });
      }
    } else if (part.type === 'retry') {
      if (this.once(`retry:${part.id}`)) {
        this.ctx.onActivity({ kind: 'notice', level: 'warning', code: 'API_RETRY', message: `provider error, attempt ${part.attempt}: ${withoutFetchHint(part.error.data.message)}` });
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
    for (const entry of this.usageByMessage.values()) addUsage(total, entry.usage);
    return total;
  }

  private recordUsage(sessionID: string, info: AssistantMessage): void {
    const key = JSON.stringify([sessionID, info.id]);
    const completed = info.time.completed !== undefined;
    if (!completed && this.usageByMessage.get(key)?.completed) return;
    this.usageByMessage.set(key, { usage: assistantUsage(info), completed, model: `${info.providerID}/${info.modelID}` });
  }

  /**
   * Done when the root session is not busy and its last message is a
   * completed assistant message. Events wake the check early; polling
   * covers a stream that dropped. A session that stays idle without an
   * answer ends with its error, or as a harness failure.
   */
  async wait(signal: AbortSignal): Promise<Finished> {
    let idleChecks = 0;
    let readFailures = 0;
    for (;;) {
      signal.throwIfAborted();
      await this.sleep(this.hub.pollMs, signal);
      try {
        const running = await this.runningSessions(signal);
        if (running.length > 0) {
          idleChecks = 0;
          readFailures = 0;
          await this.reconcileApprovals(signal);
          continue;
        }
      } catch (error) {
        if (++readFailures >= 3 || signal.aborted) throw error;
        continue;
      }
      let messages: OpenCodeMessage[];
      try {
        messages = await this.readSession(this.root, signal);
        const last = messages.at(-1)?.info;
        // StructuredOutput is a terminal tool call once the server has saved its value.
        if (last?.role === 'assistant' && last.time.completed !== undefined &&
          (last.error !== undefined || last.structured !== undefined || (last.finish !== 'tool-calls' && last.finish !== 'unknown'))) {
          await this.discoverSessions(signal);
          if (this.sessions.size === 1 || (await this.runningSessions(signal)).length === 0) return { messages };
          idleChecks = 0;
          readFailures = 0;
          continue;
        }
      } catch (error) {
        if (++readFailures >= 3 || signal.aborted) throw error;
        continue;
      }
      readFailures = 0;
      idleChecks++;
      if (this.sessionError !== undefined && idleChecks >= 3) return { messages, error: openCodeError(this.sessionError) };
      // OpenCode ends the turn on a refused approval: nothing more will come.
      if (this.refusedPermission && idleChecks >= 5) throw new Error('OpenCode a arrêté cet agent après le refus d’une approbation, sans réponse de sa part');
      if (idleChecks >= 30) throw new Error('OpenCode s’est arrêté sans donner de réponse');
    }
  }

  private async readSession(sessionID: string, signal: AbortSignal): Promise<OpenCodeMessage[]> {
    const api = this.hub.api;
    const input = { sessionID, directory: this.directory };
    try {
      return await this.hub.request((requestSignal) => api.messages(input, requestSignal), signal);
    } catch (error) {
      signal.throwIfAborted();
      if (!api.messagePage) throw error;
      return this.readMessagePages(input, api.messagePage.bind(api), signal);
    }
  }

  /** OpenCode 1.18.31 serializes paginated responses with a cursor without the full-list encoder. */
  private async readMessagePages(
    input: { sessionID: string; directory: string },
    getPage: NonNullable<OpenCodeApi['messagePage']>,
    signal: AbortSignal,
  ): Promise<OpenCodeMessage[]> {
    const pages: OpenCodeMessage[][] = [];
    const cursors = new Set<string>();
    let before: string | undefined;
    for (;;) {
      try {
        const page = await this.hub.request((requestSignal) => getPage({ ...input, ...(before === undefined ? {} : { before }) }, requestSignal), signal);
        pages.push(page.messages);
        if (page.before === undefined) break;
        if (cursors.has(page.before)) throw new Error('OpenCode repeated a message cursor');
        cursors.add(page.before);
        before = page.before;
      } catch (error) {
        signal.throwIfAborted();
        // An authoritative latest page is required for completion. The last,
        // cursorless page can still hit the old encoder on the original user message.
        if (pages.length === 0) throw error;
        if (!errorInfo(error).message.includes('Expected OutputFormatJsonSchema')) this.reportIncompleteUsage();
        break;
      }
    }
    return pages.reverse().flat();
  }

  private sleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        this.wake = undefined;
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.wake = done;
      if (signal.aborted) done();
      else signal.addEventListener('abort', done, { once: true });
    });
  }

  async result(finished: Finished, signal: AbortSignal): Promise<AgentResult> {
    const { messages } = finished;
    const assistants = messages.map((m) => m.info).filter((info): info is AssistantMessage => info.role === 'assistant');
    for (const info of assistants) this.recordUsage(this.root, info);
    await deadline((accountingSignal) => this.captureUsage(accountingSignal, false), this.hub.stopTimeoutMs, signal).catch(() =>
      this.reportIncompleteUsage());

    const last = assistants.at(-1);
    const lastParts = messages.at(-1)?.info.role === 'assistant' ? (messages.at(-1)?.parts ?? []) : [];
    const observedModels = [...new Set([...this.usageByMessage.values()].map((entry) => entry.model))];
    const base: Pick<AgentResult, 'usage' | 'model' | 'session' | 'observedModels'> = {
      usage: this.streamedUsage(),
      session: this.root,
      ...(last === undefined ? {} : { model: `${last.providerID}/${last.modelID}` }),
      ...(observedModels.length === 0 ? {} : { observedModels }),
    };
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

  /** The cancellation listener starts this independently of any in-flight poll. */
  async stop(): Promise<boolean> {
    let confirmed = false;
    await deadline(async (signal) => {
      const issued = new Set<string>();
      const abort = async (sessionID: string) => {
        if (issued.has(sessionID)) return;
        const stopped = await this.hub.request(
          (requestSignal) => this.hub.api.abort({ sessionID, directory: this.directory }, requestSignal), signal,
        );
        if (stopped === false) throw new Error('OpenCode declined to abort the session');
        issued.add(sessionID);
      };
      await abort(this.root);
      for (;;) {
        await this.discoverSessions(signal);
        const active = await this.runningSessions(signal);
        if (active.length === 0) break;
        await Promise.all(active.map(abort));
        await sleep(this.hub.pollMs, undefined, { signal, ref: false });
      }
      confirmed = true;
      await this.captureUsage(signal, true);
    }, this.hub.stopTimeoutMs).catch(() => { if (confirmed) this.reportIncompleteUsage(); });
    return confirmed;
  }

  private async runningSessions(signal: AbortSignal): Promise<string[]> {
    const status = await this.hub.request((requestSignal) => this.hub.api.status({ directory: this.directory }, requestSignal), signal);
    return [...this.sessions].filter((id) => status[id] !== undefined && status[id].type !== 'idle');
  }

  private async discoverSessions(signal: AbortSignal): Promise<void> {
    // Set iteration also visits children appended by track().
    for (const sessionID of this.sessions) {
      signal.throwIfAborted();
      const children = await this.hub.request(
        (requestSignal) => this.hub.api.children({ sessionID, directory: this.directory }, requestSignal), signal,
      );
      for (const child of children) this.hub.track(this, child.id);
    }
  }

  /** Reconcile observations from SSE and REST by session and message id. */
  private async captureUsage(signal: AbortSignal, includeRoot: boolean): Promise<void> {
    let incomplete = false;
    await this.discoverSessions(signal).catch(() => { incomplete = true; });
    for (const sessionID of this.sessions) {
      if (sessionID === this.root && !includeRoot) continue;
      if (signal.aborted) {
        incomplete = true;
        break;
      }
      try {
        const messages = await this.readSession(sessionID, signal);
        for (const { info } of messages) {
          if (info.role === 'assistant') this.recordUsage(sessionID, info);
        }
      } catch {
        incomplete = true;
      }
    }
    if (incomplete) this.reportIncompleteUsage();
  }

  private reportIncompleteUsage(): void {
    if (this.once('incomplete-usage')) this.ctx.onActivity({
      kind: 'notice', level: 'warning', code: 'USAGE_INCOMPLETE',
      message: 'OpenCode usage could not be verified for every session; the total includes only observations received',
    });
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

const CONNECTION_FAILURE = /cannot connect|unable to connect|connection (?:was )?(?:closed|reset|refused|error)|socket|certificate verification|fetch failed|ECONN|ENOTFOUND|ETIMEDOUT/i;

const MODEL_NOT_INCLUDED = /not available (?:in|on|for) your (?:subscription|plan|tier)|subscription tier|(?:does not|doesn't) have access to (?:the |this )?model|model is not (?:available|enabled) for (?:your|this) (?:account|organization|plan)/i;

/** Bun ends its network errors with advice for the developer who called fetch(). */
function withoutFetchHint(message: string): string {
  return message.replace(/\s*For more information, pass `verbose: true`[\s\S]*$/, '');
}

/** AssistantMessage.error and session.error, in the executor's error codes. */
export function openCodeError(raw: unknown): AgentError {
  const error = (raw ?? {}) as { name?: unknown; data?: Record<string, unknown> };
  const data = error.data ?? {};
  const message = typeof data['message'] === 'string' && data['message'] !== ''
    ? withoutFetchHint(data['message']) : String(error.name ?? 'OpenCode error');
  const status = typeof data['statusCode'] === 'number' ? data['statusCode'] : undefined;
  // No HTTP answer at all: the provider was never reached, the agent did nothing wrong.
  if (status === undefined && (error.name === 'APIError' || error.name === 'UnknownError') && CONNECTION_FAILURE.test(message)) {
    return { code: 'PROVIDER', message, retryable: true };
  }
  // The key works, this model does not come with the account: another key will not help, another model will.
  if (MODEL_NOT_INCLUDED.test(message)) return { code: 'MODEL', message };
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
  const status = openCodeHttpStatus(error);
  if (status === 401 || status === 403) return 'AUTH';
  if (status === 404 || status === 400) return 'AGENT_ERROR';
  return 'HARNESS';
}

interface CacheEntry<T> {
  promise: Promise<T>;
  expires: number;
}

function cached<T>(map: Map<string, CacheEntry<T>>, key: string, load: () => Promise<T>): Promise<T> {
  const current = map.get(key);
  const now = Date.now();
  if (current && current.expires > now) return current.promise;
  map.delete(key);
  if (map.size >= 64) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  const entry = { promise: load(), expires: now + 30_000 };
  entry.promise.catch(() => { if (map.get(key) === entry) map.delete(key); });
  map.set(key, entry);
  return entry.promise;
}

async function deadline<T>(operation: (signal: AbortSignal) => Promise<T>, ms: number, parent?: AbortSignal): Promise<T> {
  const controller = new AbortController();
  const signal = parent === undefined ? controller.signal : AbortSignal.any([parent, controller.signal]);
  signal.throwIfAborted();
  const timer = setTimeout(() => controller.abort(new Error(`OpenCode did not respond within ${ms} ms`)), ms);
  let onAbort!: () => void;
  try {
    return await new Promise<T>((resolve, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
      Promise.resolve().then(() => {
        signal.throwIfAborted();
        return operation(signal);
      }).then(resolve, reject);
    });
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  }
}

function cancelled() {
  return { status: 'error', error: { code: 'ABORTED', message: 'aborted' } } as const;
}

function num(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}
