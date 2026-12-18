import { WorkflowError } from '../errors.js';
import type { MessageParams } from '../i18n.js';

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

/** Takes a JSON snapshot before the runtime commits to a completed result. */
export function prepareWorkflowResult(value: unknown): JsonValue | undefined {
  return value === undefined ? undefined : copyJsonValue(value, '$', new WeakSet());
}

function copyJsonValue(value: unknown, path: string, active: WeakSet<object>): JsonValue {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw unsupported(path, 'non-finite numbers are not supported', 'error.output.nonFinite');
    return value;
  }
  if (typeof value !== 'object') throw unsupported(path, `${typeof value} values are not supported`, 'error.output.type', { type: typeof value });
  if (active.has(value)) throw unsupported(path, 'cyclic values are not supported', 'error.output.cyclic');
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) throw unsupported(path, 'invalid dates are not supported', 'error.output.invalidDate');
    return value.toISOString();
  }

  active.add(value);
  try {
    if (Array.isArray(value)) {
      return Array.from(value, (entry: unknown, index) =>
        entry === undefined ? null : copyJsonValue(entry, `${path}[${index}]`, active),
      );
    }
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw unsupported(path, `${Object.prototype.toString.call(value)} is not supported`, 'error.output.prototype', { type: Object.prototype.toString.call(value) });
    }
    const result: Record<string, JsonValue> = Object.create(null);
    for (const [key, entry] of Object.entries(value)) {
      if (entry !== undefined) result[key] = copyJsonValue(entry, `${path}[${JSON.stringify(key)}]`, active);
    }
    return result;
  } finally {
    active.delete(value);
  }
}

function unsupported(path: string, message: string, messageKey: string, params: MessageParams = {}): WorkflowError {
  return new WorkflowError('OUTPUT_NOT_SERIALIZABLE', `cannot serialize workflow result at ${path}: ${message}`, {
    messageKey,
    params: { ...params, path },
  });
}
