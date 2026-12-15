import { Ajv, type ValidateFunction } from 'ajv';
import { WorkflowError } from '../errors.js';
import type { JsonSchema } from '../executor/types.js';
import { canonicalJson } from './hash.js';

/** Same cap as Claude Code's StructuredOutput retries. */
export const MAX_STRUCTURED_OUTPUT_FAILURES = 5;

function createAjv(): Ajv {
  return new Ajv({
    allErrors: true,
    // Accept the keywords and formats found in real schemas (description,
    // format: 'uri'...) without failing on them; the meta-schema check still
    // rejects malformed schemas.
    strict: false,
    validateFormats: false,
    logger: false,
  });
}

/** Distinct schemas kept compiled; past this, the cache starts over (long-lived processes). */
const MAX_CACHED_SCHEMAS = 512;
let ajv = createAjv();
const cache = new Map<string, ValidateFunction>();

export interface CompiledSchema {
  schema: JsonSchema;
  validate(value: unknown): { valid: true } | { valid: false; error: string };
}

/**
 * Compiles an agent() schema. Like Claude Code, the root must be an object
 * schema whose `required` keys are all declared in `properties`; anything
 * else is an invalid schema and throws.
 */
export function compileSchema(schema: unknown): CompiledSchema {
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) {
    throw invalidSchema('the schema must be a JSON Schema object');
  }
  const s = schema as JsonSchema;
  if (s['type'] !== 'object') throw invalidSchema("the root of the schema must have type: 'object'");
  const properties = s['properties'];
  if (properties !== undefined && (properties === null || typeof properties !== 'object' || Array.isArray(properties))) {
    throw invalidSchema('properties must be an object');
  }
  const required = s['required'];
  if (required !== undefined) {
    if (!Array.isArray(required) || !required.every((key) => typeof key === 'string')) {
      throw invalidSchema('required must be an array of strings');
    }
    const declared = (properties ?? {}) as Record<string, unknown>;
    const missing = required.filter((key) => !Object.prototype.hasOwnProperty.call(declared, key));
    if (missing.length > 0) throw invalidSchema(`required keys missing from properties: ${missing.join(', ')}`);
  }

  const key = canonicalJson(s);
  let validator = cache.get(key);
  if (!validator) {
    if (cache.size >= MAX_CACHED_SCHEMAS) {
      cache.clear();
      ajv = createAjv();
    }
    try {
      validator = ajv.compile(s);
    } catch (error) {
      throw invalidSchema(error instanceof Error ? error.message : String(error));
    }
    cache.set(key, validator);
  }
  const fn = validator;
  const describe = ajv;
  return {
    schema: s,
    validate(value) {
      if (fn(value)) return { valid: true };
      return { valid: false, error: describe.errorsText(fn.errors, { dataVar: 'output' }) };
    },
  };
}

function invalidSchema(detail: string): WorkflowError {
  return new WorkflowError('INVALID_SCHEMA', `agent({schema}) received an invalid JSON Schema: ${detail}`, { kind: 'TypeError' });
}

/**
 * Finds a JSON object in the final text of an executor without native
 * structured output: the whole text, a fenced block, or the outermost braces.
 */
export function extractJson(text: string | undefined): { found: true; value: unknown } | { found: false } {
  if (text === undefined) return { found: false };
  const candidates: string[] = [text.trim()];
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  if (fence?.[1] !== undefined) candidates.push(fence[1].trim());
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first !== -1 && last > first) candidates.push(text.slice(first, last + 1));
  for (const candidate of candidates) {
    if (candidate === '') continue;
    try {
      return { found: true, value: JSON.parse(candidate) as unknown };
    } catch {
      // try the next candidate
    }
  }
  return { found: false };
}

/** Instruction appended to the prompt when the runtime enforces the schema itself. */
export function structuredOutputPrompt(prompt: string, schema: JsonSchema): string {
  return `${prompt}

Your final answer must be a single JSON object that matches this JSON Schema, with no other text:
${JSON.stringify(schema)}`;
}

/** Prompt of a relaunch after an answer that did not match the schema. */
export function structuredRetryPrompt(firstPrompt: string, error: string, previousText: string | undefined): string {
  const previous = previousText === undefined ? '(no text)' : truncate(previousText, 4000);
  return `${firstPrompt}

Your previous answer was rejected: ${error}
Previous answer:
${previous}

Answer again with only a JSON object that matches the schema.`;
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}...`;
}
