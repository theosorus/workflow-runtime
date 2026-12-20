/**
 * OTLP/HTTP trace export, protobuf encoding (D25). Field numbers come from
 * opentelemetry-proto (collector/trace/v1/trace_service.proto,
 * trace/v1/trace.proto, common/v1/common.proto, resource/v1/resource.proto),
 * read on 2026-12-19. Phoenix accepts only this encoding over HTTP.
 */

export type AttributeValue = string | number | boolean | readonly string[];
export type Attributes = Record<string, AttributeValue | undefined>;

/** OpenTelemetry SpanKind. */
export const SPAN_KIND_INTERNAL = 1;

export type StatusCode = 'unset' | 'ok' | 'error';

export interface SpanEvent {
  timeMs: number;
  name: string;
  attributes?: Attributes;
}

export interface SpanData {
  /** 32 hexadecimal characters. */
  traceId: string;
  /** 16 hexadecimal characters. */
  spanId: string;
  parentSpanId?: string;
  name: string;
  startMs: number;
  endMs: number;
  attributes: Attributes;
  events?: SpanEvent[];
  status?: { code: StatusCode; message?: string };
}

export interface ResourceSpans {
  resource: Attributes;
  scope: { name: string; version?: string };
  spans: SpanData[];
}

const STATUS_CODES: Record<StatusCode, number> = { unset: 0, ok: 1, error: 2 };

/** Encodes an ExportTraceServiceRequest. */
export function encodeTraceRequest(batches: readonly ResourceSpans[]): Uint8Array {
  return concat(batches.map((batch) => message(1, encodeResourceSpans(batch))));
}

function encodeResourceSpans({ resource, scope, spans }: ResourceSpans): Uint8Array {
  const scopeBytes = concat([string(1, scope.name), scope.version === undefined ? EMPTY : string(2, scope.version)]);
  const scopeSpans = concat([message(1, scopeBytes), ...spans.map((span) => message(2, encodeSpan(span)))]);
  return concat([message(1, concat(attributes(1, resource))), message(2, scopeSpans)]);
}

function encodeSpan(span: SpanData): Uint8Array {
  const status = span.status ?? { code: 'unset' };
  const statusBytes = concat([
    status.message ? string(2, status.message) : EMPTY,
    STATUS_CODES[status.code] === 0 ? EMPTY : varintField(3, BigInt(STATUS_CODES[status.code])),
  ]);
  return concat([
    bytesField(1, hex(span.traceId, 16)),
    bytesField(2, hex(span.spanId, 8)),
    span.parentSpanId === undefined ? EMPTY : bytesField(4, hex(span.parentSpanId, 8)),
    string(5, span.name),
    varintField(6, BigInt(SPAN_KIND_INTERNAL)),
    fixed64Field(7, nanos(span.startMs)),
    fixed64Field(8, nanos(Math.max(span.endMs, span.startMs))),
    ...attributes(9, span.attributes),
    ...(span.events ?? []).map((event) => message(11, concat([
      fixed64Field(1, nanos(event.timeMs)),
      string(2, event.name),
      ...attributes(3, event.attributes ?? {}),
    ]))),
    message(15, statusBytes),
  ]);
}

function attributes(field: number, values: Attributes): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) continue;
    if (typeof value === 'number' && !Number.isFinite(value)) continue;
    out.push(message(field, concat([string(1, key), message(2, anyValue(value))])));
  }
  return out;
}

function anyValue(value: AttributeValue): Uint8Array {
  if (typeof value === 'string') return string(1, value);
  if (typeof value === 'boolean') return varintField(2, value ? 1n : 0n);
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) ? varintField(3, BigInt.asUintN(64, BigInt(value))) : doubleField(4, value);
  }
  return message(5, concat(value.map((item) => message(1, string(1, item)))));
}

/** Milliseconds since the epoch, possibly fractional, to nanoseconds. */
function nanos(ms: number): bigint {
  const whole = Math.floor(ms);
  return BigInt(whole) * 1_000_000n + BigInt(Math.round((ms - whole) * 1_000_000));
}

const EMPTY = new Uint8Array(0);
const encoder = new TextEncoder();

function tag(field: number, wireType: number): Uint8Array {
  return varint(BigInt((field << 3) | wireType));
}

function varint(value: bigint): Uint8Array {
  const out: number[] = [];
  let rest = value;
  do {
    let byte = Number(rest & 0x7fn);
    rest >>= 7n;
    if (rest > 0n) byte |= 0x80;
    out.push(byte);
  } while (rest > 0n);
  return Uint8Array.from(out);
}

function varintField(field: number, value: bigint): Uint8Array {
  return concat([tag(field, 0), varint(value)]);
}

function fixed64Field(field: number, value: bigint): Uint8Array {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, value, true);
  return concat([tag(field, 1), bytes]);
}

function doubleField(field: number, value: number): Uint8Array {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setFloat64(0, value, true);
  return concat([tag(field, 1), bytes]);
}

function bytesField(field: number, value: Uint8Array): Uint8Array {
  return concat([tag(field, 2), varint(BigInt(value.length)), value]);
}

function string(field: number, value: string): Uint8Array {
  return bytesField(field, encoder.encode(value));
}

function message(field: number, value: Uint8Array): Uint8Array {
  return bytesField(field, value);
}

function hex(value: string, length: number): Uint8Array {
  if (!new RegExp(`^[0-9a-f]{${length * 2}}$`).test(value)) throw new Error(`invalid trace identifier: ${value}`);
  return Uint8Array.from(value.match(/../g)!.map((pair) => Number.parseInt(pair, 16)));
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  let length = 0;
  for (const part of parts) length += part.length;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}
