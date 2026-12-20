import { randomBytes } from 'node:crypto';
import { t } from '../i18n.js';
import { encodeTraceRequest, type Attributes, type SpanData, type SpanEvent, type StatusCode } from './otlp.js';

/** Base URL of an OTLP/HTTP receiver, for instance Phoenix on http://127.0.0.1:6006 (D25). */
export const TRACES_ENDPOINT_ENV = 'DW_TRACES_ENDPOINT';
/** Groups the traces of one conversation (the Builder's), set by the client. */
export const TRACES_SESSION_ENV = 'DW_TRACES_SESSION';

/** Phoenix projects. A name without spaces passes unchanged through OTEL_RESOURCE_ATTRIBUTES. */
export const WORKFLOW_PROJECT = 'dynamic-workflow';
export const BUILDER_PROJECT = 'dynamic-workflow-builder';

const BATCH_DELAY_MS = 1000;
const EXPORT_TIMEOUT_MS = 5000;
export const DEFAULT_CLOSE_TIMEOUT_MS = 3000;
/** Longest text kept in one attribute or event. */
export const MAX_TEXT = 100_000;

export interface TracerOptions {
  /** Receiver base URL, or its traces URL (ending in /v1/traces). */
  endpoint: string;
  /** Phoenix project (resource attribute openinference.project.name). */
  project: string;
  /** Told once, on the first failed export. Traces never fail a run. */
  onError?: (message: string) => void;
  fetch?: typeof fetch;
  batchDelayMs?: number;
}

/**
 * Collects finished spans and sends them in batches. An unreachable receiver
 * loses the traces, never the run: errors are reported once and dropped.
 */
export class Tracer {
  readonly tracesUrl: string;
  readonly project: string;
  private pending: SpanData[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly inflight = new Set<Promise<void>>();
  private reported = false;
  private closed = false;
  private readonly send: typeof fetch;
  private readonly delay: number;

  constructor(private readonly options: TracerOptions) {
    this.tracesUrl = tracesUrl(options.endpoint);
    this.project = options.project;
    this.send = options.fetch ?? fetch;
    this.delay = options.batchDelayMs ?? BATCH_DELAY_MS;
  }

  record(span: SpanData): void {
    if (this.closed) return;
    this.pending.push(span);
    if (this.timer === undefined) {
      this.timer = setTimeout(() => this.flush(), this.delay);
      this.timer.unref?.();
    }
  }

  /** Sends what is pending now. */
  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.pending.length === 0) return;
    const spans = this.pending;
    this.pending = [];
    const body = encodeTraceRequest([{
      resource: { 'service.name': 'dynamic-workflow', 'openinference.project.name': this.project },
      scope: { name: 'dw' },
      spans,
    }]);
    const sent = this.send(this.tracesUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-protobuf' },
      body,
      signal: AbortSignal.timeout(EXPORT_TIMEOUT_MS),
    }).then(async (response) => {
      if (!response.ok) this.fail(`HTTP ${response.status}`);
      await response.body?.cancel().catch(() => undefined);
    }, (error: unknown) => this.fail(error instanceof Error ? (causeMessage(error) ?? error.message) : String(error)))
      .finally(() => this.inflight.delete(sent));
    this.inflight.add(sent);
  }

  /** Sends the rest and waits for the exports, `timeoutMs` at most. */
  async close(timeoutMs = DEFAULT_CLOSE_TIMEOUT_MS): Promise<void> {
    this.flush();
    this.closed = true;
    if (this.inflight.size === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all([...this.inflight]),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
    ]);
    clearTimeout(timer);
  }

  private fail(reason: string): void {
    if (this.reported) return;
    this.reported = true;
    this.options.onError?.(`${this.tracesUrl}: ${reason}`);
  }
}

/** A tracer from DW_TRACES_ENDPOINT, or undefined when traces are off. */
export function tracerFromEnvironment(
  env: Record<string, string | undefined>,
  project: string,
  onError?: (message: string) => void,
): Tracer | undefined {
  const endpoint = env[TRACES_ENDPOINT_ENV]?.trim();
  if (!endpoint) return undefined;
  try {
    return new Tracer({ endpoint, project, ...(onError === undefined ? {} : { onError }) });
  } catch (error) {
    onError?.(error instanceof Error ? error.message : String(error));
    return undefined;
  }
}

export function tracesUrl(endpoint: string): string {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error(`${TRACES_ENDPOINT_ENV} is not a URL: ${endpoint}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`${TRACES_ENDPOINT_ENV} must be an http(s) URL: ${endpoint}`);
  const base = url.href.replace(/\/+$/, '');
  return base.endsWith('/v1/traces') ? base : `${base}/v1/traces`;
}

export function newTraceId(): string {
  return randomBytes(16).toString('hex');
}

export function newSpanId(): string {
  return randomBytes(8).toString('hex');
}

/** W3C traceparent of a sampled span. */
export function traceparent(traceId: string, spanId: string): string {
  return `00-${traceId}-${spanId}-01`;
}

/** A span being built. end() hands it to the tracer once. */
export class OpenSpan {
  readonly spanId = newSpanId();
  readonly attributes: Attributes;
  readonly events: SpanEvent[] = [];
  status: { code: StatusCode; message?: string } = { code: 'unset' };
  /** Latest end among the children, to stretch a parent that closes early. */
  childEnd = 0;
  endMs: number | undefined;

  constructor(
    readonly traceId: string,
    readonly name: string,
    readonly startMs: number,
    attributes: Attributes,
    readonly parent?: OpenSpan | { spanId: string },
  ) {
    this.attributes = { ...attributes };
  }

  event(name: string, timeMs: number, attributes?: Attributes): void {
    this.events.push({ name, timeMs, ...(attributes === undefined ? {} : { attributes }) });
  }

  end(tracer: Tracer, endMs: number): void {
    if (this.endMs !== undefined) return;
    this.endMs = Math.max(endMs, this.startMs, this.childEnd);
    if (this.parent instanceof OpenSpan) this.parent.childEnd = Math.max(this.parent.childEnd, this.endMs);
    tracer.record({
      traceId: this.traceId,
      spanId: this.spanId,
      ...(this.parent === undefined ? {} : { parentSpanId: this.parent.spanId }),
      name: this.name,
      startMs: this.startMs,
      endMs: this.endMs,
      attributes: this.attributes,
      ...(this.events.length === 0 ? {} : { events: this.events }),
      status: this.status,
    });
  }
}

/** Long texts are cut: a trace shows the beginning and says how much is missing. */
export function clip(text: string, max = MAX_TEXT): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n${t('telemetry.clipped', { count: text.length - max })}`;
}

/** JSON for an attribute, or undefined when the value cannot be serialized. */
export function json(value: unknown, max = MAX_TEXT): string | undefined {
  if (value === undefined) return undefined;
  try {
    const text = JSON.stringify(value, null, 2);
    return text === undefined ? undefined : clip(text, max);
  } catch {
    return undefined;
  }
}

function causeMessage(error: Error): string | undefined {
  const cause: unknown = (error as { cause?: unknown }).cause;
  return cause instanceof Error ? cause.message : undefined;
}
