import type {
  AgentActivity,
  AgentRequest,
  AgentResult,
  CallPlan,
  CallPlanInput,
  Executor,
  ExecutorCapabilities,
  ExecutorContext,
  JsonSchema,
  Usage,
} from './types.js';

/** What a scripted fake agent does. Every field is optional. */
export interface FakeResponse {
  status?: AgentResult['status'];
  text?: string;
  structured?: unknown;
  usage?: Partial<Usage>;
  error?: AgentResult['error'];
  /** Simulated duration, in milliseconds. */
  latencyMs?: number;
  /** Makes `run()` reject with this value instead of returning a result. */
  throw?: unknown;
  /** Reported through ctx.onActivity when the attempt starts. */
  activity?: AgentActivity[];
  /** Cumulative usage reported through ctx.onUsage when the attempt starts, in order. */
  usageUpdates?: Partial<Usage>[];
  /** Model and session the fake says it used. */
  model?: string;
  session?: string;
}

export type FakeResponder = (
  request: Omit<AgentRequest, 'signal'>,
  ctx: ExecutorContext,
) => FakeResponse | undefined | Promise<FakeResponse | undefined>;

export interface FakeExecutorOptions {
  id?: string;
  protocolVersion?: string;
  capabilities?: Partial<ExecutorCapabilities>;
  /** Called for every attempt. Returning undefined falls back to the default response. */
  respond?: FakeResponder;
  /** Default latency, or a function of the request. */
  latencyMs?: number | ((request: Omit<AgentRequest, 'signal'>, ctx: ExecutorContext) => number);
  /** Default usage of every attempt. */
  usage?: Partial<Usage>;
  /** Becomes the executor's plan() (D6 translation, refusals). Without it, the capabilities decide. */
  plan?: (input: CallPlanInput) => CallPlan;
}

export interface FakeCall {
  request: Omit<AgentRequest, 'signal'>;
  ctx: ExecutorContext;
  /** Order in which `run()` was entered, starting at 0. */
  order: number;
  startedAt: number;
  endedAt?: number;
  result?: AgentResult;
  thrown?: unknown;
}

export const FAKE_DEFAULT_CAPABILITIES: ExecutorCapabilities = {
  structuredOutput: 'native',
  enforceReadOnly: true,
  toolLists: true,
  streamingUsage: false,
  cancel: true,
  mcp: false,
  skills: false,
  agentType: true,
};

/**
 * Scriptable executor for tests and for CLI runs without a real harness.
 * By default it answers `fake: <label>` and, with a schema, the smallest
 * object that the schema accepts.
 */
export class FakeExecutor implements Executor {
  readonly id: string;
  readonly protocolVersion: string;
  readonly capabilities: ExecutorCapabilities;
  readonly calls: FakeCall[] = [];
  inFlight = 0;
  maxInFlight = 0;

  private readonly options: FakeExecutorOptions;

  constructor(options: FakeExecutorOptions = {}) {
    this.options = options;
    this.id = options.id ?? 'fake';
    this.protocolVersion = options.protocolVersion ?? '1';
    this.capabilities = { ...FAKE_DEFAULT_CAPABILITIES, ...options.capabilities };
    if (options.plan) this.plan = options.plan;
  }

  plan?: (input: CallPlanInput) => CallPlan;

  async run(request: AgentRequest, ctx: ExecutorContext): Promise<AgentResult> {
    const { signal, ...visible } = request;
    const call: FakeCall = { request: visible, ctx, order: this.calls.length, startedAt: Date.now() };
    this.calls.push(call);
    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    try {
      const scripted = (await this.options.respond?.(visible, ctx)) ?? {};
      for (const activity of scripted.activity ?? []) ctx.onActivity(activity);
      for (const update of scripted.usageUpdates ?? []) ctx.onUsage({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ...update });
      const latency = scripted.latencyMs ?? this.defaultLatency(visible, ctx);
      if (latency > 0) {
        const aborted = await sleep(latency, signal);
        if (aborted) {
          const result: AgentResult = { status: 'error', error: { message: 'aborted', code: 'ABORTED' } };
          call.result = result;
          return result;
        }
      }
      if ('throw' in scripted) {
        call.thrown = scripted.throw;
        throw scripted.throw;
      }
      const result = this.buildResult(visible, scripted);
      call.result = result;
      return result;
    } finally {
      this.inFlight--;
      call.endedAt = Date.now();
    }
  }

  /** Prompts of every attempt, in call order. */
  get prompts(): string[] {
    return this.calls.map((call) => call.request.prompt);
  }

  private defaultLatency(request: Omit<AgentRequest, 'signal'>, ctx: ExecutorContext): number {
    const latency = this.options.latencyMs;
    if (typeof latency === 'function') return latency(request, ctx);
    return latency ?? 0;
  }

  private buildResult(request: Omit<AgentRequest, 'signal'>, scripted: FakeResponse): AgentResult {
    const status = scripted.status ?? 'ok';
    const usage: Usage = {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      ...this.options.usage,
      ...scripted.usage,
    };
    const result: AgentResult = { status, usage };
    if (scripted.error !== undefined) result.error = scripted.error;
    if (scripted.model !== undefined) result.model = scripted.model;
    if (scripted.session !== undefined) result.session = scripted.session;
    if (status !== 'ok') return result;

    const hasText = scripted.text !== undefined;
    const hasStructured = 'structured' in scripted;
    if (scripted.text !== undefined) result.text = scripted.text;
    if (hasStructured) result.structured = scripted.structured;
    if (!hasText && !hasStructured) {
      if (request.schema !== undefined) {
        const sample = sampleFromSchema(request.schema);
        if (this.capabilities.structuredOutput === 'native') result.structured = sample;
        else result.text = JSON.stringify(sample);
      } else {
        result.text = `fake: ${request.label}`;
      }
    }
    return result;
  }
}

/** Resolves true when the signal aborted before the delay elapsed. */
function sleep(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(true);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(false);
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Smallest value accepted by common JSON Schemas. Good enough for a fake. */
export function sampleFromSchema(schema: unknown): unknown {
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) return null;
  const s = schema as JsonSchema;
  if ('const' in s) return s['const'];
  const enumValues = s['enum'];
  if (Array.isArray(enumValues) && enumValues.length > 0) return enumValues[0];
  const rawType = s['type'];
  const type = Array.isArray(rawType) ? rawType[0] : rawType;
  switch (type) {
    case 'object': {
      const out: Record<string, unknown> = {};
      const properties = (s['properties'] ?? {}) as Record<string, unknown>;
      const required = Array.isArray(s['required']) ? (s['required'] as unknown[]) : [];
      for (const key of required) {
        if (typeof key === 'string') out[key] = sampleFromSchema(properties[key]);
      }
      return out;
    }
    case 'array': {
      const min = typeof s['minItems'] === 'number' ? s['minItems'] : 0;
      return Array.from({ length: min }, () => sampleFromSchema(s['items']));
    }
    case 'string':
      return 'x'.repeat(typeof s['minLength'] === 'number' ? s['minLength'] : 0);
    case 'number':
    case 'integer':
      return typeof s['minimum'] === 'number' ? s['minimum'] : 0;
    case 'boolean':
      return false;
    case 'null':
      return null;
    default: {
      for (const key of ['anyOf', 'oneOf', 'allOf']) {
        const options = s[key];
        if (Array.isArray(options) && options.length > 0) return sampleFromSchema(options[0]);
      }
      return null;
    }
  }
}
