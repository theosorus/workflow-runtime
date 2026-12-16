import type { Program } from 'acorn';
import { scriptChildren, type AnyNode } from './load.js';
import { evaluateLiteral } from './meta.js';

export interface WorkflowInput {
  name: string;
  defaultValue: string | boolean | number;
}

/**
 * A convenience for clients, not a schema or a validation rule. Only offer a
 * form when every use of args is a direct property with a scalar ?? default.
 * A computed access, alias, shadowing binding or conflicting default makes the
 * whole form ambiguous. The plain JSON editor remains authoritative.
 */
export function describeInputs(program: Program): WorkflowInput[] {
  const values = new Map<string, WorkflowInput['defaultValue']>();
  const pending = [...program.body].reverse() as AnyNode[];
  while (pending.length > 0) {
    const node = pending.pop()!;
    if (node.type === 'ExportNamedDeclaration') continue;
    if (node.type === 'LogicalExpression' && node['operator'] === '??') {
      const name = argumentName(node['left'] as AnyNode);
      if (name !== undefined) {
        const fallback = node['right'] as AnyNode;
        if (!['Literal', 'TemplateLiteral', 'UnaryExpression'].includes(fallback.type)) return [];
        const value = evaluateLiteral(fallback, []);
        if (!isScalar(value) || (values.has(name) && values.get(name) !== value)) return [];
        values.set(name, value);
        continue;
      }
    }
    if (node.type === 'Identifier' && node['name'] === 'args') return [];
    for (const child of scriptChildren(node).reverse()) pending.push(child);
  }
  return Array.from(values, ([name, defaultValue]) => ({ name, defaultValue }));
}

function argumentName(left: AnyNode): string | undefined {
  const member = left.type === 'ChainExpression' ? left['expression'] as AnyNode : left;
  if (member.type !== 'MemberExpression') return undefined;
  const receiver = member['object'] as AnyNode;
  if (receiver.type !== 'Identifier' || receiver['name'] !== 'args') return undefined;
  const property = member['property'] as AnyNode;
  const name = !member['computed'] ? property['name'] : property.type === 'Literal' ? property['value'] : undefined;
  return typeof name === 'string' && name.trim() !== '' && !/[\p{Cc}\p{Cs}]/u.test(name) ? name : undefined;
}

function isScalar(value: unknown): value is WorkflowInput['defaultValue'] {
  if (typeof value === 'string') return !/\p{Cs}/u.test(value);
  if (typeof value === 'number') return Number.isFinite(value) && !Object.is(value, -0) &&
    (!Number.isInteger(value) || Number.isSafeInteger(value));
  return typeof value === 'boolean';
}
