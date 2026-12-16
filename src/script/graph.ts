import { tokenizer } from 'acorn';
import { analyzeScriptFile, scriptChildren, type AnyNode } from './load.js';
import type { WorkflowMeta } from './meta.js';

type Kind = 'agent' | 'phase' | 'parallel' | 'pipeline' | 'workflow' | 'loop' | 'condition' | 'lane' | 'function';

/** Offsets are UTF-16 code units in the original script, like JS string indices. */
interface SourceRange {
  start: number;
  end: number;
}

interface GraphNode {
  id: string;
  kind: Kind;
  title: string;
  line: number;
  children: GraphNode[];
  detail?: string;
  agent?: {
    label?: string;
    model?: string;
    executor?: string;
    prompt?: SourceRange & { text?: string };
    options?: SourceRange & { insert?: true };
  };
}

interface WorkflowGraph {
  version: 1;
  meta: WorkflowMeta;
  nodes: GraphNode[];
}

export async function describeWorkflowGraph(path: string): Promise<WorkflowGraph> {
  const { script, program } = await analyzeScriptFile(path);
  const nodes = program.body.flatMap((node) => collect(node as AnyNode, script.source));
  return { version: 1, meta: script.meta, nodes };
}

function collect(node: AnyNode | undefined, source: string): GraphNode[] {
  if (!node || node.type === 'ExportNamedDeclaration') return [];
  const visit = (child: AnyNode | undefined) => collect(child, source);
  const children = () => scriptChildren(node).flatMap(visit);
  switch (node.type) {
    case 'CallExpression': {
      const callee = node['callee'] as AnyNode;
      if (callee.type !== 'Identifier') return children();
      const args = node['arguments'] as AnyNode[];
      const first = args[0];
      switch (callee['name']) {
        case 'agent':
          return [...args.flatMap(visit), agent(node, first, args[1], source)];
        case 'phase':
          return [...args.flatMap(visit), item(node, 'phase', literalText(first) ?? 'Phase dynamique')];
        case 'workflow':
          return [...args.flatMap(visit), item(node, 'workflow', 'Sous-workflow', [], literalText(first))];
        case 'parallel': {
          if (first?.type !== 'ArrayExpression') return [...args.flatMap(visit), item(node, 'parallel', 'Parallèle', [], 'Branches calculées à l’exécution')];
          const lanes = (first['elements'] as Array<AnyNode | null>).flatMap((element, index) => element
            ? [item(element, 'lane', `Branche ${index + 1}`, visit(element))]
            : []);
          return [item(node, 'parallel', 'Parallèle', lanes)];
        }
        case 'pipeline':
          return [...visit(first), item(node, 'pipeline', 'Pipeline', args.slice(1).flatMap(visit), 'Une chaîne par entrée')];
        default:
          return children();
      }
    }
    case 'IfStatement':
    case 'ConditionalExpression': {
      const consequent = node['consequent'] as AnyNode;
      const alternate = node['alternate'] as AnyNode | null;
      const lanes = [item(consequent, 'lane', 'Si vrai', visit(consequent))];
      if (alternate) lanes.push(item(alternate, 'lane', 'Sinon', visit(alternate)));
      const test = visit(node['test'] as AnyNode);
      return lanes.some((lane) => lane.children.length > 0)
        ? [...test, item(node, 'condition', 'Condition', lanes)] : test;
    }
    case 'SwitchStatement': {
      const lanes = (node['cases'] as AnyNode[]).map((branch, index) =>
        item(branch, 'lane', branch['test'] ? `Cas ${index + 1}` : 'Par défaut', visit(branch)));
      return lanes.some((lane) => lane.children.length > 0)
        ? [...visit(node['discriminant'] as AnyNode), item(node, 'condition', 'Sélection', lanes)]
        : visit(node['discriminant'] as AnyNode);
    }
    case 'ForStatement':
    case 'ForInStatement':
    case 'ForOfStatement':
    case 'WhileStatement':
    case 'DoWhileStatement': {
      const result = children();
      return result.length ? [item(node, 'loop', 'Boucle', result, 'Répétitions selon le script')] : [];
    }
    case 'FunctionDeclaration': {
      const result = children();
      const name = (node['id'] as AnyNode | null)?.['name'];
      return result.length ? [item(node, 'function', typeof name === 'string' ? name : 'Fonction', result, 'Définition de fonction')] : [];
    }
    default:
      return children();
  }
}

function agent(node: AnyNode, prompt: AnyNode | undefined, options: AnyNode | undefined, source: string): GraphNode {
  const label = literalText(property(options, 'label'));
  const model = literalText(property(options, 'model'));
  const executor = literalText(property(property(options, 'dw'), 'executor'));
  const spread = prompt?.type === 'SpreadElement' || options?.type === 'SpreadElement';
  const settings = {
    ...(label === undefined ? {} : { label }),
    ...(model === undefined ? {} : { model }),
    ...(executor === undefined ? {} : { executor }),
    ...(prompt === undefined || spread ? {} : { prompt: { ...range(prompt), ...literalPrompt(prompt) } }),
    ...(options === undefined
      ? prompt === undefined || spread ? {} : { options: optionsInsertion(node, prompt, source) }
      : spread ? {} : { options: range(options) }),
  };
  const title = label || literalText(prompt)?.trim().split(/\s+/).slice(0, 6).join(' ') || 'Agent';
  return { ...item(node, 'agent', title), agent: settings };
}

function optionsInsertion(call: AnyNode, prompt: AnyNode, source: string): SourceRange & { insert: true } {
  const closing = call.end - 1;
  const tokens = tokenizer(source.slice(prompt.end, closing), { ecmaVersion: 'latest' });
  const comma = [...tokens].find((token) => token.type.label === ',');
  const start = comma === undefined ? closing : prompt.end + comma.start;
  return { start, end: start, insert: true };
}

function item(node: AnyNode, kind: Kind, title: string, children: GraphNode[] = [], detail?: string): GraphNode {
  return {
    id: `${kind}:${node.start}`,
    kind,
    title,
    line: node.loc?.start.line ?? 1,
    children,
    ...(detail === undefined ? {} : { detail }),
  };
}

function range(node: AnyNode): SourceRange {
  return { start: node.start, end: node.end };
}

function literalText(node: AnyNode | undefined): string | undefined {
  if (node?.type === 'Literal' && typeof node['value'] === 'string') return node['value'];
  if (node?.type === 'TemplateLiteral' && (node['expressions'] as AnyNode[]).length === 0) {
    const first = (node['quasis'] as AnyNode[])[0]?.['value'] as { cooked?: string };
    return first?.cooked;
  }
  return undefined;
}

function literalPrompt(node: AnyNode): { text?: string } {
  const text = literalText(node);
  return text === undefined ? {} : { text };
}

function property(node: AnyNode | undefined, name: string): AnyNode | undefined {
  if (node?.type !== 'ObjectExpression') return undefined;
  for (const entry of (node['properties'] as AnyNode[]).slice().reverse()) {
    if (entry.type !== 'Property') return undefined;
    const key = entry['key'] as AnyNode;
    const keyName = entry['computed'] || key.type !== 'Identifier' ? literalText(key) : key['name'];
    if (keyName === undefined && entry['computed']) return undefined;
    if (keyName === name) return entry['value'] as AnyNode;
  }
  return undefined;
}
