import type { Node } from 'acorn';

export type AnyNode = Node & Record<string, unknown>;

export function scriptChildren(node: AnyNode): AnyNode[] {
  return Object.values(node).flatMap((value: unknown) => Array.isArray(value)
    ? value.filter(isNode) : isNode(value) ? [value] : []);
}

function isNode(value: unknown): value is AnyNode {
  return value !== null && typeof value === 'object' && typeof (value as { type?: unknown }).type === 'string';
}

export function walk(root: AnyNode, visit: (node: AnyNode) => void): void {
  const stack: AnyNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop() as AnyNode;
    visit(node);
    for (const child of scriptChildren(node).reverse()) stack.push(child);
  }
}

export function isIdentifier(node: AnyNode | undefined, name: string): boolean {
  return node?.type === 'Identifier' && node['name'] === name;
}

/** Id of a node of the static graph. Runs report the same id for the calls they can locate. */
export function graphNodeId(kind: string, node: Node): string {
  return `${kind}:${node.start}`;
}

export function literalText(node: AnyNode | undefined): string | undefined {
  if (node?.type === 'Literal' && typeof node['value'] === 'string') return node['value'];
  if (node?.type === 'TemplateLiteral' && (node['expressions'] as AnyNode[]).length === 0) {
    const first = (node['quasis'] as AnyNode[])[0]?.['value'] as { cooked?: string };
    return first?.cooked;
  }
  return undefined;
}

/** Name of an object key known without running the script. */
export function keyName(entry: AnyNode): string | undefined {
  const key = entry['key'] as AnyNode;
  if (!entry['computed'] && key.type === 'Identifier') return key['name'] as string;
  return literalText(key);
}

/** Value of an object literal's field, unless a later spread or computed key could replace it. */
export function property(node: AnyNode | undefined, name: string): AnyNode | undefined {
  if (node?.type !== 'ObjectExpression') return undefined;
  for (const entry of (node['properties'] as AnyNode[]).slice().reverse()) {
    if (entry.type !== 'Property') return undefined;
    const key = keyName(entry);
    if (key === undefined && entry['computed']) return undefined;
    if (key === name) return entry['value'] as AnyNode;
  }
  return undefined;
}

export interface LiteralEntry {
  name: string;
  entry: AnyNode;
  key: AnyNode;
  value: AnyNode;
}

/** Fields of an object literal whose keys are all known: no spread, no computed key, no accessor. */
export function literalEntries(node: AnyNode | undefined): LiteralEntry[] | undefined {
  if (node?.type !== 'ObjectExpression') return undefined;
  const entries: LiteralEntry[] = [];
  for (const entry of node['properties'] as AnyNode[]) {
    const name = entry.type === 'Property' && entry['kind'] === 'init' ? keyName(entry) : undefined;
    if (name === undefined) return undefined;
    entries.push({ name, entry, key: entry['key'] as AnyNode, value: entry['value'] as AnyNode });
  }
  return entries;
}

/** Direct calls to agent(), with the options node when the arguments are positional. */
export function agentCalls(root: AnyNode): { call: AnyNode; options: AnyNode | undefined }[] {
  const calls: { call: AnyNode; options: AnyNode | undefined }[] = [];
  walk(root, (node) => {
    if (node.type !== 'CallExpression' || !isIdentifier(node['callee'] as AnyNode, 'agent')) return;
    const [prompt, options] = node['arguments'] as AnyNode[];
    const spread = prompt?.type === 'SpreadElement' || options?.type === 'SpreadElement';
    calls.push({ call: node, options: spread ? undefined : options });
  });
  return calls;
}
