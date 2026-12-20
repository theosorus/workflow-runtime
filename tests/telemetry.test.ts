import { describe, expect, it } from 'vitest';
import { claudeTraceEnvironment } from '../src/executor/claude-code.js';
import { FakeExecutor } from '../src/executor/fake.js';
import { encodeTraceRequest, type SpanData } from '../src/telemetry/otlp.js';
import { RunTrace } from '../src/telemetry/run-trace.js';
import { Tracer, tracesUrl } from '../src/telemetry/tracer.js';
import { run } from './helpers.js';

/** Minimal protobuf wire reader, independent from the encoder under test. */
type Field = { wire: number; value: bigint | Uint8Array };

function read(bytes: Uint8Array): Map<number, Field[]> {
  const fields = new Map<number, Field[]>();
  let offset = 0;
  const varint = (): bigint => {
    let result = 0n;
    let shift = 0n;
    for (;;) {
      const byte = bytes[offset++]!;
      result |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return result;
      shift += 7n;
    }
  };
  while (offset < bytes.length) {
    const key = Number(varint());
    const field = key >> 3;
    const wire = key & 7;
    let value: bigint | Uint8Array;
    if (wire === 0) value = varint();
    else if (wire === 1) {
      value = new DataView(bytes.buffer, bytes.byteOffset + offset, 8).getBigUint64(0, true);
      offset += 8;
    } else if (wire === 2) {
      const length = Number(varint());
      value = bytes.subarray(offset, offset + length);
      offset += length;
    } else throw new Error(`unexpected wire type ${wire}`);
    fields.set(field, [...(fields.get(field) ?? []), { wire, value }]);
  }
  return fields;
}

const text = (value: Field['value']) => new TextDecoder().decode(value as Uint8Array);
const hex = (value: Field['value']) => Buffer.from(value as Uint8Array).toString('hex');
const sub = (fields: Map<number, Field[]>, field: number) => (fields.get(field) ?? []).map((item) => read(item.value as Uint8Array));
const one = (fields: Map<number, Field[]>, field: number) => fields.get(field)?.[0]?.value;

interface DecodedSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  start: bigint;
  end: bigint;
  attributes: Record<string, string | number | boolean | string[]>;
  events: string[];
  status: number;
}

function anyValue(fields: Map<number, Field[]>): string | number | boolean | string[] {
  if (fields.has(1)) return text(one(fields, 1)!);
  if (fields.has(2)) return one(fields, 2) === 1n;
  if (fields.has(3)) return Number(BigInt.asIntN(64, one(fields, 3) as bigint));
  if (fields.has(4)) {
    const view = new DataView(new ArrayBuffer(8));
    view.setBigUint64(0, one(fields, 4) as bigint, true);
    return view.getFloat64(0, true);
  }
  return sub(sub(fields, 5)[0]!, 1).map((item) => anyValue(item) as string);
}

function attributes(list: Map<number, Field[]>[]): DecodedSpan['attributes'] {
  return Object.fromEntries(list.map((kv) => [text(one(kv, 1)!), anyValue(sub(kv, 2)[0]!)]));
}

function decode(body: Uint8Array): { resource: DecodedSpan['attributes']; scope: string; spans: DecodedSpan[] } {
  const [resourceSpans] = sub(read(body), 1);
  const resource = attributes(sub(sub(resourceSpans!, 1)[0]!, 1));
  const [scopeSpans] = sub(resourceSpans!, 2);
  const scope = text(one(sub(scopeSpans!, 1)[0]!, 1)!);
  const spans = sub(scopeSpans!, 2).map((span): DecodedSpan => ({
    traceId: hex(one(span, 1)!),
    spanId: hex(one(span, 2)!),
    ...(span.has(4) ? { parentSpanId: hex(one(span, 4)!) } : {}),
    name: text(one(span, 5)!),
    start: one(span, 7) as bigint,
    end: one(span, 8) as bigint,
    attributes: attributes(sub(span, 9)),
    events: sub(span, 11).map((event) => text(one(event, 2)!)),
    status: Number(one(sub(span, 15)[0]!, 3) ?? 0n),
  }));
  return { resource, scope, spans };
}

function capture(): { tracer: Tracer; bodies: Uint8Array[]; spans: () => DecodedSpan[] } {
  const bodies: Uint8Array[] = [];
  const tracer = new Tracer({
    endpoint: 'http://127.0.0.1:6006',
    project: 'test-project',
    batchDelayMs: 5,
    fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(init?.body as Uint8Array);
      return new Response(null, { status: 200 });
    }) as typeof fetch,
  });
  return { tracer, bodies, spans: () => bodies.flatMap((body) => decode(body).spans) };
}

describe('OTLP encoding', () => {
  it('writes the trace_service.proto fields', () => {
    const span: SpanData = {
      traceId: '0123456789abcdef0123456789abcdef',
      spanId: '0011223344556677',
      parentSpanId: '8899aabbccddeeff',
      name: 'agent é',
      startMs: 1_700_000_000_000.5,
      endMs: 1_700_000_001_000,
      attributes: { text: 'v', count: 42, negative: -3, ratio: 0.25, flag: true, list: ['a', 'b'], skipped: undefined },
      events: [{ timeMs: 1_700_000_000_500, name: 'message', attributes: { text: 'hi' } }],
      status: { code: 'error', message: 'boom' },
    };
    const decoded = decode(encodeTraceRequest([{ resource: { 'service.name': 'dw' }, scope: { name: 'dw' }, spans: [span] }]));
    expect(decoded.resource).toEqual({ 'service.name': 'dw' });
    expect(decoded.scope).toBe('dw');
    const [out] = decoded.spans;
    expect(out).toEqual({
      traceId: span.traceId,
      spanId: span.spanId,
      parentSpanId: span.parentSpanId,
      name: 'agent é',
      start: 1_700_000_000_000_500_000n,
      end: 1_700_000_001_000_000_000n,
      attributes: { text: 'v', count: 42, negative: -3, ratio: 0.25, flag: true, list: ['a', 'b'] },
      events: ['message'],
      status: 2,
    });
  });

  it('refuses malformed identifiers', () => {
    expect(() => encodeTraceRequest([{ resource: {}, scope: { name: 'dw' }, spans: [{
      traceId: 'xyz', spanId: '0011223344556677', name: 'a', startMs: 0, endMs: 0, attributes: {},
    }] }])).toThrow(/invalid trace identifier/);
  });
});

describe('tracer', () => {
  it('derives the traces URL from a base URL', () => {
    expect(tracesUrl('http://127.0.0.1:6006')).toBe('http://127.0.0.1:6006/v1/traces');
    expect(tracesUrl('http://127.0.0.1:6006/')).toBe('http://127.0.0.1:6006/v1/traces');
    expect(tracesUrl('https://host/api/public/otel/v1/traces')).toBe('https://host/api/public/otel/v1/traces');
    expect(() => tracesUrl('ftp://host')).toThrow(/http/);
    expect(() => tracesUrl('not a url')).toThrow(/URL/);
  });

  it('reports an unreachable receiver once and never blocks', async () => {
    const errors: string[] = [];
    const tracer = new Tracer({
      endpoint: 'http://127.0.0.1:9',
      project: 'p',
      onError: (message) => errors.push(message),
      fetch: (async () => { throw new TypeError('fetch failed'); }) as typeof fetch,
    });
    const span = { traceId: '0'.repeat(32), spanId: '1'.repeat(16), name: 'a', startMs: 0, endMs: 1, attributes: {} };
    tracer.record(span);
    tracer.flush();
    tracer.record({ ...span, spanId: '2'.repeat(16) });
    await tracer.close(1000);
    expect(errors).toEqual(['http://127.0.0.1:9/v1/traces: fetch failed']);
  });
});

describe('run trace', () => {
  it('nests phases, agents, attempts and tools under the run', async () => {
    const { tracer, spans } = capture();
    const executor = new FakeExecutor({
      usage: { input: 10, output: 5, cacheRead: 100, costUsd: 0.01 },
      respond: (request) => ({
        text: `done ${request.label}`,
        model: 'model-x',
        activity: request.label === 'scan'
          ? [{ kind: 'tool-call', id: 't1', tool: 'Read', input: { path: 'a.ts' } }, { kind: 'tool-result', id: 't1', ok: true, output: 'content' }]
          : [],
      }),
    });
    const trace = new RunTrace(tracer, { input: { topic: 'x' } });
    const result = await run("phase('Cadrage')\nawait agent('lis le code', { label: 'scan' })\nphase('Synthèse')\nreturn await agent('résume', { label: 'sum' })", {
      executor, trace, args: { topic: 'x' },
    });
    trace.finish({ output: result.result });
    await tracer.close();

    const all = spans();
    const byName = (name: string) => all.filter((span) => span.name === name);
    const [root] = byName('test');
    expect(root?.parentSpanId).toBeUndefined();
    expect(root?.attributes['openinference.span.kind']).toBe('CHAIN');
    expect(JSON.parse(root?.attributes['input.value'] as string)).toEqual({ topic: 'x' });
    expect(root?.attributes['output.value']).toBe('done sum');
    expect(root?.attributes['session.id']).toBe(result.runId);
    expect(root?.status).toBe(1);

    const [cadrage] = byName('Cadrage');
    const [synthese] = byName('Synthèse');
    expect(cadrage?.parentSpanId).toBe(root?.spanId);
    expect(synthese?.parentSpanId).toBe(root?.spanId);

    const [scan] = byName('scan');
    expect(scan?.parentSpanId).toBe(cadrage?.spanId);
    expect(scan?.attributes['openinference.span.kind']).toBe('AGENT');
    expect(scan?.attributes['input.value']).toBe('lis le code');
    expect(scan?.attributes['output.value']).toBe('done scan');
    expect(scan?.attributes['dw.usage.cost_usd']).toBe(0.01);
    expect(scan?.attributes['llm.token_count.total']).toBeUndefined();
    expect(byName('sum')[0]?.parentSpanId).toBe(synthese?.spanId);

    const models = all.filter((span) => span.attributes['openinference.span.kind'] === 'LLM');
    expect(models).toHaveLength(2);
    const scanModel = models.find((span) => span.parentSpanId === scan?.spanId);
    expect(scanModel?.attributes).toMatchObject({
      'llm.model_name': 'model-x',
      'llm.token_count.prompt': 110,
      'llm.token_count.completion': 5,
      'llm.token_count.total': 115,
      'llm.token_count.prompt_details.cache_read': 100,
      'output.value': 'done scan',
    });

    const [tool] = byName('Read');
    expect(tool?.parentSpanId).toBe(scan?.spanId);
    expect(tool?.attributes).toMatchObject({ 'openinference.span.kind': 'TOOL', 'tool.name': 'Read', 'output.value': 'content' });
    expect(new Set(all.map((span) => span.traceId)).size).toBe(1);
    for (const span of all) expect(span.end >= span.start).toBe(true);
    expect(root!.end >= scan!.end).toBe(true);

    const context = executor.calls[0]?.ctx.trace;
    expect(context?.traceparent).toBe(`00-${root?.traceId}-${scan?.spanId}-01`);
    expect(context?.endpoint).toBe('http://127.0.0.1:6006/v1/traces');
    expect(context?.resource).toEqual({ 'openinference.project.name': 'test-project' });
  });

  it('leaves model and tool spans to a harness that exports its own', async () => {
    const { tracer, spans } = capture();
    const executor = new FakeExecutor({
      capabilities: { nativeTraces: true },
      respond: () => ({ text: 'ok', activity: [{ kind: 'tool-call', id: 't1', tool: 'Read' }, { kind: 'tool-result', id: 't1', ok: true }] }),
    });
    const trace = new RunTrace(tracer);
    await run("return await agent('a', { label: 'only' })", { executor, trace });
    trace.finish();
    await tracer.close();
    expect(spans().map((span) => span.attributes['openinference.span.kind']).sort()).toEqual(['AGENT', 'CHAIN']);
  });

  it('marks a failed agent and keeps its error', async () => {
    const { tracer, spans } = capture();
    const executor = new FakeExecutor({
      respond: () => ({ status: 'error', error: { name: 'AgentError', code: 'PROVIDER', message: 'provider down' } }),
    });
    const trace = new RunTrace(tracer);
    await run("return await agent('a', { label: 'broken' })", { executor, trace });
    trace.finish();
    await tracer.close();
    const [agent] = spans().filter((span) => span.name === 'broken');
    expect(agent?.status).toBe(2);
    expect(agent?.events).toContain('exception');
  });
});

describe('Claude Code trace environment', () => {
  const context = {
    traceparent: '00-0123456789abcdef0123456789abcdef-0011223344556677-01',
    endpoint: 'http://127.0.0.1:6006/v1/traces',
    resource: { 'openinference.project.name': 'dynamic workflow' },
  };

  it('nests Claude Code spans under the agent and keeps metrics and logs off', () => {
    expect(claudeTraceEnvironment(context, {})).toMatchObject({
      CLAUDE_CODE_ENABLE_TELEMETRY: '1',
      CLAUDE_CODE_ENHANCED_TELEMETRY_BETA: '1',
      OTEL_TRACES_EXPORTER: 'otlp',
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://127.0.0.1:6006/v1/traces',
      OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: 'http/protobuf',
      OTEL_RESOURCE_ATTRIBUTES: 'openinference.project.name=dynamic%20workflow',
      TRACEPARENT: context.traceparent,
      OTEL_METRICS_EXPORTER: 'none',
      OTEL_LOGS_EXPORTER: 'none',
    });
  });

  it('keeps the user’s own telemetry settings', () => {
    const env = claudeTraceEnvironment(context, { OTEL_METRICS_EXPORTER: 'otlp', OTEL_LOGS_EXPORTER: 'otlp', OTEL_RESOURCE_ATTRIBUTES: 'team=core' });
    expect(env['OTEL_METRICS_EXPORTER']).toBeUndefined();
    expect(env['OTEL_LOGS_EXPORTER']).toBeUndefined();
    expect(env['OTEL_RESOURCE_ATTRIBUTES']).toBe('team=core,openinference.project.name=dynamic%20workflow');
  });
});
