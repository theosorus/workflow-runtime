import type { Node } from 'acorn';
import type { ScriptIssue } from '../errors.js';

export interface WorkflowPhaseMeta {
  title: string;
  detail?: string;
  /** Display only: it does not choose the model (Claude Code semantics). */
  model?: string;
  [key: string]: unknown;
}

export interface WorkflowMeta {
  name: string;
  description: string;
  whenToUse?: string;
  phases?: WorkflowPhaseMeta[];
  /** Unknown keys are kept as they are. */
  [key: string]: unknown;
}

type AnyNode = Node & Record<string, unknown>;

class NotLiteral extends Error {
  constructor(
    readonly node: AnyNode,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Evaluates a pure literal: objects, arrays, strings, numbers, booleans, null
 * and template strings without interpolation. Anything else (identifiers,
 * calls, spreads, getters, computed keys) is refused.
 */
export function evaluateLiteral(node: Node, issues: ScriptIssue[]): unknown {
  try {
    return evaluate(node as AnyNode);
  } catch (error) {
    if (error instanceof NotLiteral) {
      issues.push({ code: 'META_NOT_LITERAL', message: error.message, ...position(error.node) });
      return undefined;
    }
    throw error;
  }
}

function evaluate(node: AnyNode): unknown {
  switch (node.type) {
    case 'ObjectExpression': {
      const out: Record<string, unknown> = {};
      for (const prop of node['properties'] as AnyNode[]) {
        if (prop.type === 'SpreadElement') throw new NotLiteral(prop, 'meta must be a pure literal: spread is not allowed');
        if (prop['kind'] !== 'init' || prop['method']) {
          throw new NotLiteral(prop, 'meta must be a pure literal: getters, setters and methods are not allowed');
        }
        if (prop['computed']) throw new NotLiteral(prop, 'meta must be a pure literal: computed keys are not allowed');
        if (prop['shorthand']) {
          throw new NotLiteral(prop, 'meta must be a pure literal: shorthand properties refer to variables');
        }
        const key = propertyKey(prop['key'] as AnyNode);
        Object.defineProperty(out, key, {
          value: evaluate(prop['value'] as AnyNode),
          writable: true,
          enumerable: true,
          configurable: true,
        });
      }
      return out;
    }
    case 'ArrayExpression': {
      const out: unknown[] = [];
      for (const element of node['elements'] as (AnyNode | null)[]) {
        if (element === null) throw new NotLiteral(node, 'meta must be a pure literal: array holes are not allowed');
        if (element.type === 'SpreadElement') throw new NotLiteral(element, 'meta must be a pure literal: spread is not allowed');
        out.push(evaluate(element));
      }
      return out;
    }
    case 'Literal': {
      if (node['regex'] !== undefined) throw new NotLiteral(node, 'meta must be a pure literal: regular expressions are not allowed');
      if (node['bigint'] !== undefined) throw new NotLiteral(node, 'meta must be a pure literal: BigInt is not allowed');
      return node['value'];
    }
    case 'TemplateLiteral': {
      const expressions = node['expressions'] as AnyNode[];
      if (expressions.length > 0) {
        throw new NotLiteral(expressions[0] as AnyNode, 'meta must be a pure literal: template interpolation is not allowed');
      }
      const quasis = node['quasis'] as { value: { cooked?: string | null } }[];
      return quasis.map((q) => q.value.cooked ?? '').join('');
    }
    case 'UnaryExpression': {
      const argument = node['argument'] as AnyNode;
      const operator = node['operator'];
      if ((operator === '-' || operator === '+') && argument.type === 'Literal' && typeof argument['value'] === 'number') {
        return operator === '-' ? -(argument['value'] as number) : (argument['value'] as number);
      }
      throw new NotLiteral(node, 'meta must be a pure literal: operators are not allowed');
    }
    case 'ParenthesizedExpression':
      return evaluate(node['expression'] as AnyNode);
    case 'Identifier':
      throw new NotLiteral(node, `meta must be a pure literal: variable "${String(node['name'])}" is not allowed`);
    case 'CallExpression':
    case 'NewExpression':
      throw new NotLiteral(node, 'meta must be a pure literal: function calls are not allowed');
    default:
      throw new NotLiteral(node, `meta must be a pure literal: ${node.type} is not allowed`);
  }
}

function propertyKey(key: AnyNode): string {
  if (key.type === 'Identifier') return String(key['name']);
  if (key.type === 'Literal' && (typeof key['value'] === 'string' || typeof key['value'] === 'number')) {
    return String(key['value']);
  }
  throw new NotLiteral(key, 'meta must be a pure literal: unsupported key');
}

export function position(node: Node): { line?: number; column?: number } {
  const loc = node.loc;
  return loc ? { line: loc.start.line, column: loc.start.column } : {};
}

/** Checks the fields Claude Code defines. Unknown fields are kept. */
export function validateMeta(value: unknown, node: Node, issues: ScriptIssue[]): WorkflowMeta | undefined {
  const at = position(node);
  const fail = (message: string) => {
    issues.push({ code: 'META_INVALID', message, ...at });
  };
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail('meta must be an object literal');
    return undefined;
  }
  const meta = value as Record<string, unknown>;
  const before = issues.length;
  if (typeof meta['name'] !== 'string' || meta['name'].trim() === '') fail('meta.name is required and must be a non-empty string');
  if (typeof meta['description'] !== 'string') fail('meta.description is required and must be a string');
  if (meta['whenToUse'] !== undefined && typeof meta['whenToUse'] !== 'string') fail('meta.whenToUse must be a string');
  const phases = meta['phases'];
  if (phases !== undefined) {
    if (!Array.isArray(phases)) {
      fail('meta.phases must be an array of { title, detail?, model? }');
    } else {
      phases.forEach((phase, i) => {
        if (phase === null || typeof phase !== 'object' || Array.isArray(phase)) {
          fail(`meta.phases[${i}] must be an object`);
          return;
        }
        const p = phase as Record<string, unknown>;
        if (typeof p['title'] !== 'string') fail(`meta.phases[${i}].title is required and must be a string`);
        if (p['detail'] !== undefined && typeof p['detail'] !== 'string') fail(`meta.phases[${i}].detail must be a string`);
        if (p['model'] !== undefined && typeof p['model'] !== 'string') fail(`meta.phases[${i}].model must be a string`);
      });
    }
  }
  return issues.length === before ? (meta as WorkflowMeta) : undefined;
}
