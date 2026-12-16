import type { Agent, GlobalEvent, Message, Part, PermissionRule, Session, SessionStatus } from '@opencode-ai/sdk/v2';
import type { OpenCodeApi, OpenCodeConnection, OpenCodeMessage } from '../../src/executor/opencode-api.js';

type PromptInput = Parameters<OpenCodeApi['promptAsync']>[0];

export interface FakeSession {
  id: string;
  directory: string;
  title: string;
  permission: PermissionRule[];
  parentID?: string;
  messages: OpenCodeMessage[];
  busy: boolean;
  aborted: boolean;
}

export interface AssistantSpec {
  text?: string;
  tokens?: { input?: number; output?: number; reasoning?: number; cacheRead?: number; cacheWrite?: number };
  cost?: number;
  structured?: unknown;
  finish?: 'stop' | 'tool-calls' | 'unknown';
  error?: unknown;
  tools?: { callID: string; tool: string; input: Record<string, unknown>; output?: string; error?: string }[];
  providerID?: string;
  modelID?: string;
}

/** What a scripted turn can do to the session it answers. */
export class Turn {
  constructor(
    readonly fake: FakeOpenCode,
    readonly session: FakeSession,
    readonly input: PromptInput,
  ) {}

  busy(): void {
    this.session.busy = true;
    this.fake.emit(this.session, { type: 'session.status', properties: { sessionID: this.session.id, status: { type: 'busy' } } });
  }

  assistant(spec: AssistantSpec = {}): void {
    const id = this.fake.nextId('msg');
    const sessionID = this.session.id;
    const info = {
      id,
      sessionID,
      role: 'assistant',
      time: { created: 1, completed: 2 },
      parentID: this.session.messages[0]?.info.id ?? 'msg_user',
      modelID: spec.modelID ?? 'deepseek-flash',
      providerID: spec.providerID ?? 'deepseek',
      mode: 'build',
      agent: this.input.agent ?? 'build',
      path: { cwd: this.session.directory, root: this.session.directory },
      cost: spec.cost ?? 0,
      tokens: {
        input: spec.tokens?.input ?? 0,
        output: spec.tokens?.output ?? 0,
        reasoning: spec.tokens?.reasoning ?? 0,
        cache: { read: spec.tokens?.cacheRead ?? 0, write: spec.tokens?.cacheWrite ?? 0 },
      },
      finish: spec.finish ?? 'stop',
      ...(spec.structured === undefined ? {} : { structured: spec.structured }),
      ...(spec.error === undefined ? {} : { error: spec.error }),
    } as unknown as Message;
    const parts: Part[] = [];
    for (const tool of spec.tools ?? []) {
      const state = tool.error
        ? { status: 'error', input: tool.input, error: tool.error, time: { start: 1, end: 2 } }
        : { status: 'completed', input: tool.input, output: tool.output ?? '', title: tool.tool, metadata: {}, time: { start: 1, end: 2 } };
      const running = { id: this.fake.nextId('prt'), sessionID, messageID: id, type: 'tool', callID: tool.callID, tool: tool.tool, state: { status: 'running', input: tool.input, time: { start: 1 } } } as unknown as Part;
      this.fake.emit(this.session, { type: 'message.part.updated', properties: { sessionID, part: running, time: 1 } });
      const done = { ...running, state } as unknown as Part;
      parts.push(done);
      this.fake.emit(this.session, { type: 'message.part.updated', properties: { sessionID, part: done, time: 2 } });
    }
    if (spec.text !== undefined) {
      const text = { id: this.fake.nextId('prt'), sessionID, messageID: id, type: 'text', text: spec.text, time: { start: 1, end: 2 } } as unknown as Part;
      parts.push(text);
      this.fake.emit(this.session, { type: 'message.part.updated', properties: { sessionID, part: text, time: 2 } });
    }
    this.session.messages.push({ info, parts });
    this.fake.emit(this.session, { type: 'message.updated', properties: { sessionID, info } });
  }

  idle(): void {
    this.session.busy = false;
    this.fake.emit(this.session, { type: 'session.status', properties: { sessionID: this.session.id, status: { type: 'idle' } } });
    this.fake.emit(this.session, { type: 'session.idle', properties: { sessionID: this.session.id } });
  }

  emit(payload: Record<string, unknown>): void {
    this.fake.emit(this.session, payload);
  }

  /** A subagent session of this one (task tool). */
  child(): FakeSession {
    const child = this.fake.addSession(this.session.directory, 'child', [], this.session.id);
    this.fake.emit(this.session, { type: 'session.created', properties: { sessionID: child.id, info: { id: child.id, parentID: this.session.id } } });
    return child;
  }

  abortRequested(): Promise<void> {
    return new Promise((resolve) => {
      const check = () => (this.session.aborted ? resolve() : setTimeout(check, 2));
      check();
    });
  }
}

export type Behavior = (turn: Turn) => void | Promise<void>;

export const DEFAULT_AGENTS: Agent[] = [
  {
    name: 'build',
    mode: 'primary',
    options: {},
    permission: [
      { permission: '*', pattern: '*', action: 'allow' },
      { permission: 'external_directory', pattern: '*', action: 'ask' },
      { permission: 'question', pattern: '*', action: 'allow' },
      { permission: 'read', pattern: '*', action: 'allow' },
      { permission: 'read', pattern: '*.env', action: 'ask' },
    ],
  },
  {
    name: 'explore',
    mode: 'subagent',
    options: {},
    permission: [
      { permission: '*', pattern: '*', action: 'allow' },
      { permission: '*', pattern: '*', action: 'deny' },
      { permission: 'grep', pattern: '*', action: 'allow' },
      { permission: 'read', pattern: '*', action: 'allow' },
    ],
  },
];

/** An OpenCode server in memory, behind the adapter's OpenCodeApi. */
export class FakeOpenCode implements OpenCodeApi {
  readonly sessions = new Map<string, FakeSession>();
  readonly prompts: PromptInput[] = [];
  readonly aborts: string[] = [];
  readonly rejectedPermissions: Parameters<OpenCodeApi['rejectPermission']>[0][] = [];
  readonly rejectedQuestions: string[] = [];
  pendingRequests?: NonNullable<OpenCodeApi['pendingRequests']>;
  agentList: Agent[] = DEFAULT_AGENTS;
  defaultAgentName: string | undefined;
  variants: Record<string, string[]> = { 'deepseek/deepseek-flash': ['low', 'high', 'max'] };
  /** false: the event stream stays silent, completion must come from polling. */
  streamEvents = true;
  /**
   * Like opencode 1.18.31: listing the messages of a session whose user
   * message carries a json_schema format fails ("Expected OutputFormatJsonSchema").
   */
  formatListingBug = true;
  behavior: Behavior = (turn) => {
    turn.busy();
    turn.assistant({ text: 'pong', tokens: { input: 10, output: 5, reasoning: 2, cacheRead: 1 }, cost: 0.001 });
    turn.idle();
  };
  closed = false;

  private counter = 0;
  private readonly queue: GlobalEvent[] = [];
  private wakeStream: (() => void) | undefined;

  connection(): OpenCodeConnection {
    return {
      api: this,
      url: 'http://fake',
      close: async () => {
        this.closed = true;
      },
    };
  }

  nextId(prefix: string): string {
    return `${prefix}_${String(++this.counter).padStart(4, '0')}`;
  }

  addSession(directory: string, title: string, permission: PermissionRule[], parentID?: string): FakeSession {
    const session: FakeSession = { id: this.nextId('ses'), directory, title, permission, messages: [], busy: false, aborted: false, ...(parentID ? { parentID } : {}) };
    this.sessions.set(session.id, session);
    return session;
  }

  emit(session: FakeSession, payload: Record<string, unknown>): void {
    if (!this.streamEvents) return;
    this.queue.push({ directory: session.directory, payload: { id: this.nextId('evt'), ...payload } } as unknown as GlobalEvent);
    this.wakeStream?.();
  }

  async createSession(input: { directory: string; title: string; permission: PermissionRule[] }): Promise<Session> {
    const session = this.addSession(input.directory, input.title, input.permission);
    return { id: session.id } as Session;
  }

  async promptAsync(input: PromptInput): Promise<void> {
    this.prompts.push(input);
    const session = this.sessions.get(input.sessionID);
    if (!session) throw new Error('no session');
    session.messages.push({
      info: {
        id: this.nextId('msg'),
        sessionID: session.id,
        role: 'user',
        time: { created: 1 },
        agent: input.agent ?? 'build',
        model: { providerID: 'deepseek', modelID: 'deepseek-flash' },
        ...(input.format === undefined ? {} : { format: input.format }),
      } as Message,
      parts: [],
    });
    session.busy = true;
    const turn = new Turn(this, session, input);
    setTimeout(() => {
      void Promise.resolve(this.behavior(turn)).catch(() => undefined);
    }, 1);
  }

  async abort(input: { sessionID: string }): Promise<void> {
    this.aborts.push(input.sessionID);
    const session = this.sessions.get(input.sessionID);
    if (session) session.aborted = true;
  }

  async messages(input: { sessionID: string }): Promise<OpenCodeMessage[]> {
    const messages = [...(this.sessions.get(input.sessionID)?.messages ?? [])];
    if (this.formatListingBug && messages.some((m) => m.info.role === 'user' && m.info.format?.type === 'json_schema')) {
      throw new Error('Expected OutputFormatJsonSchema, got {"type":"json_schema"}');
    }
    return messages;
  }

  readonly pageReads: Array<string | undefined> = [];

  async messagePage(input: { sessionID: string; before?: string }): Promise<{ messages: OpenCodeMessage[]; before?: string }> {
    this.pageReads.push(input.before);
    const messages = this.sessions.get(input.sessionID)?.messages ?? [];
    const boundary = input.before === undefined ? messages.length : messages.findIndex((message) => message.info.id === input.before);
    const message = messages[boundary - 1];
    if (!message) return { messages: [] };
    if (this.formatListingBug && boundary === 1 && message.info.role === 'user' && message.info.format?.type === 'json_schema') {
      throw new Error('Expected OutputFormatJsonSchema, got {"type":"json_schema"}');
    }
    return { messages: [message], ...(boundary > 1 ? { before: message.info.id } : {}) };
  }

  async message(input: { sessionID: string; messageID: string }): Promise<OpenCodeMessage> {
    const found = this.sessions.get(input.sessionID)?.messages.find((m) => m.info.id === input.messageID);
    if (!found) throw new Error('message not found');
    return found;
  }

  async children(input: { sessionID: string }): Promise<Session[]> {
    return [...this.sessions.values()].filter((s) => s.parentID === input.sessionID).map((s) => ({ id: s.id }) as Session);
  }

  async status(input: { directory: string }, _signal?: AbortSignal): Promise<Record<string, SessionStatus>> {
    const out: Record<string, SessionStatus> = {};
    for (const session of this.sessions.values()) {
      if (session.directory === input.directory && session.busy) out[session.id] = { type: 'busy' };
    }
    return out;
  }

  async agents(): Promise<Agent[]> {
    return this.agentList;
  }

  async defaultAgent(): Promise<string | undefined> {
    return this.defaultAgentName;
  }

  async providers() {
    const providers = new Map<string, { id: string; models: Record<string, { variants: Record<string, object> }> }>();
    for (const [key, variants] of Object.entries(this.variants)) {
      const [providerID, modelID] = key.split('/') as [string, string];
      const provider = providers.get(providerID) ?? { id: providerID, models: {} };
      provider.models[modelID] = { variants: Object.fromEntries(variants.map((v) => [v, {}])) };
      providers.set(providerID, provider);
    }
    return { providers: [...providers.values()], default: {} } as unknown as Awaited<ReturnType<OpenCodeApi['providers']>>;
  }

  async rejectPermission(input: Parameters<OpenCodeApi['rejectPermission']>[0]): Promise<void> {
    this.rejectedPermissions.push(input);
  }

  async rejectQuestion(input: { requestID: string }): Promise<void> {
    this.rejectedQuestions.push(input.requestID);
  }

  async *events(signal: AbortSignal): AsyncIterable<GlobalEvent> {
    yield { directory: 'global', payload: { id: 'evt_0', type: 'server.connected', properties: {} } } as unknown as GlobalEvent;
    while (!signal.aborted) {
      const next = this.queue.shift();
      if (next) {
        yield next;
        continue;
      }
      await new Promise<void>((resolve) => {
        this.wakeStream = resolve;
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
      this.wakeStream = undefined;
    }
  }
}
