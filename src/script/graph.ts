import { tokenizer } from 'acorn';
import { resolveLanguage } from '../errors.js';
import { currentLocale, translate, withLocale, type Language, type MessageParams } from '../i18n.js';
import { graphNodeId, literalEntries, literalText, property, scriptChildren, type AnyNode } from './ast.js';
import { canonicalExecutorId, EXECUTOR_ALIAS, PERMISSION_MODES } from './dw-options.js';
import { describeInputs, type WorkflowInput } from './inputs.js';
import { analyzeScriptFile, type LoadScriptOptions } from './load.js';
import type { WorkflowMeta } from './meta.js';

type Kind = 'agent' | 'phase' | 'parallel' | 'pipeline' | 'workflow' | 'loop' | 'condition' | 'lane' | 'function';

/** Offsets are UTF-16 code units in the original script, like JS string indices. */
interface SourceRange {
  start: number;
  end: number;
}

type PromptPart = { text: string } | SourceRange;

interface EditableObject {
  fields: Record<string, SourceRange & { text?: string; list?: string[] }>;
  appendAt: number;
  hasFields: boolean;
}

interface GraphText {
  key: string;
  original: string;
  params?: MessageParams;
}

type GraphLabel = string | GraphText;

export interface GraphNode {
  id: string;
  kind: Kind;
  title: string;
  originalTitle?: string;
  titleKey?: string;
  titleParams?: MessageParams;
  line: number;
  children: GraphNode[];
  detail?: string;
  originalDetail?: string;
  detailKey?: string;
  detailParams?: MessageParams;
  locale?: Language;
  agent?: {
    label?: string;
    model?: string;
    /** Canonical id, also when the script uses dw.harness or a short name. */
    executor?: string;
    effort?: string | number;
    isolation?: string;
    /** Literal dw.permissions.mode. */
    access?: (typeof PERMISSION_MODES)[number];
    prompt?: SourceRange & { text?: string };
    promptPreview?: PromptPart[];
    options?: SourceRange & { insert?: true };
    objects?: Record<string, EditableObject>;
  };
}

export interface WorkflowGraph {
  version: 1;
  locale?: Language;
  meta: WorkflowMeta;
  inputs?: WorkflowInput[];
  nodes: GraphNode[];
}

export async function describeWorkflowGraph(path: string, options: Pick<LoadScriptOptions, 'knownExecutors' | 'locale'> = {}): Promise<WorkflowGraph> {
  const locale = options.locale === undefined ? currentLocale() : resolveLanguage(options.locale);
  return withLocale(locale, () => describeWorkflowGraphLocalized(path, options, locale));
}

async function describeWorkflowGraphLocalized(path: string, options: Pick<LoadScriptOptions, 'knownExecutors' | 'locale'>, locale: Language): Promise<WorkflowGraph> {
  const { script, program } = await analyzeScriptFile(path, options);
  const nodes = program.body.flatMap((node) => collect(node as AnyNode, script.source));
  const inputs = describeInputs(program);
  return { version: 1, locale, meta: script.meta, nodes, ...(inputs.length > 0 ? { inputs } : {}) };
}

function generated(key: string, original: string, params?: MessageParams): GraphText {
  return { key, original, ...(params === undefined ? {} : { params }) };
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
          return [...args.flatMap(visit), item(node, 'phase', literalText(first) ?? generated('graph.phase.dynamic', 'Phase dynamique'))];
        case 'workflow':
          return [...args.flatMap(visit), item(node, 'workflow', generated('graph.workflow', 'Sous-workflow'), [], literalText(first))];
        case 'parallel': {
          const mapped = mappedBranch(first);
          if (mapped) {
            const preparation = [...mapped.prepare, ...args.slice(1)].flatMap(visit);
            const branch = item(mapped.thunk, 'lane', generated('graph.eachItem', 'Pour chaque élément'), visit(mapped.thunk));
            return [...preparation, item(node, 'parallel', generated('graph.parallel', 'Parallèle'), [branch], generated('graph.oneBranchPerItem', 'Une branche par élément'))];
          }
          if (first?.type !== 'ArrayExpression') return [...args.flatMap(visit), item(node, 'parallel', generated('graph.parallel', 'Parallèle'), [], generated('graph.computedBranches', 'Branches calculées à l’exécution'))];
          const lanes = (first['elements'] as Array<AnyNode | null>).flatMap((element, index) => element
            ? [item(element, 'lane', generated('graph.branch', `Branche ${index + 1}`, { index: index + 1 }), visit(element))]
            : []);
          return [item(node, 'parallel', generated('graph.parallel', 'Parallèle'), lanes)];
        }
        case 'pipeline':
          return [...visit(first), item(node, 'pipeline', generated('graph.pipeline', 'Pipeline'), args.slice(1).flatMap(visit), generated('graph.oneChainPerInput', 'Une chaîne par entrée'))];
        default:
          return children();
      }
    }
    case 'IfStatement':
    case 'ConditionalExpression': {
      const consequent = node['consequent'] as AnyNode;
      const alternate = node['alternate'] as AnyNode | null;
      const lanes = [item(consequent, 'lane', generated('graph.ifTrue', 'Si vrai'), visit(consequent))];
      if (alternate) lanes.push(item(alternate, 'lane', generated('graph.else', 'Sinon'), visit(alternate)));
      const test = visit(node['test'] as AnyNode);
      return lanes.some((lane) => lane.children.length > 0)
        ? [...test, item(node, 'condition', generated('graph.condition', 'Condition'), lanes, expressionLabel(node['test'] as AnyNode, source))] : test;
    }
    case 'SwitchStatement': {
      const discriminant = node['discriminant'] as AnyNode;
      const lanes = (node['cases'] as AnyNode[]).map((branch, index) => {
        const test = branch['test'] as AnyNode | null;
        const expression = test ? expressionLabel(test, source) ?? String(index + 1) : undefined;
        const title = expression === undefined
          ? generated('graph.default', 'Par défaut')
          : generated('graph.case', `Cas ${expression}`, { expression });
        return item(branch, 'lane', title, visit(branch));
      });
      return lanes.some((lane) => lane.children.length > 0)
        ? [...visit(discriminant), item(node, 'condition', generated('graph.selection', 'Sélection'), lanes, expressionLabel(discriminant, source))]
        : visit(discriminant);
    }
    case 'ForStatement':
    case 'ForInStatement':
    case 'ForOfStatement':
    case 'WhileStatement':
    case 'DoWhileStatement': {
      const result = children();
      return result.length ? [item(node, 'loop', generated('graph.loop', 'Boucle'), result, loopLabel(node, source))] : [];
    }
    case 'FunctionDeclaration': {
      const result = children();
      const name = (node['id'] as AnyNode | null)?.['name'];
      return result.length ? [item(node, 'function', typeof name === 'string' ? name : generated('graph.function', 'Fonction'), result, generated('graph.functionDefinition', 'Définition de fonction'))] : [];
    }
    default:
      return children();
  }
}

/** For parallel(items.map(item => () => agent(...))), keep the branch
 * inside parallel, once, even if items is known today. Calls needed to
 * obtain the collection still precede the fork. */
function mappedBranch(node: AnyNode | undefined): { prepare: AnyNode[]; thunk: AnyNode } | undefined {
  if (node?.type !== 'CallExpression') return undefined;
  const member = node['callee'] as AnyNode;
  if (member.type !== 'MemberExpression' || member['computed'] || (member['property'] as AnyNode)['name'] !== 'map') return undefined;
  const [mapper, ...args] = node['arguments'] as AnyNode[];
  if (mapper?.type !== 'ArrowFunctionExpression' || mapper['async']) return undefined;
  const thunk = mapper['body'] as AnyNode;
  if (thunk.type !== 'ArrowFunctionExpression' && thunk.type !== 'FunctionExpression') return undefined;
  return { prepare: [member, ...args, ...(mapper['params'] as AnyNode[])], thunk };
}

// Only quote a short, single-line expression. Conditions that call other
// agents must not duplicate their prompts on the containing control node.
function expressionLabel(node: AnyNode | null, source: string): string | undefined {
  if (!node || node.end - node.start > 64) return undefined;
  const text = source.slice(node.start, node.end);
  if (/[\n\r\u2028\u2029]|\/[*/]/.test(text)) return undefined;
  const pending = [node];
  while (pending.length) {
    const current = pending.pop()!;
    switch (current.type) {
      case 'CallExpression':
        if (source.slice(current.start, current.end) !== 'budget.remaining()') return undefined;
        break;
      case 'Identifier':
      case 'Literal':
      case 'LogicalExpression':
      case 'BinaryExpression':
      case 'UnaryExpression':
      case 'MemberExpression':
      case 'ChainExpression':
        pending.push(...scriptChildren(current));
        break;
      default: return undefined;
    }
  }
  return text;
}

function loopLabel(node: AnyNode, source: string): GraphLabel {
  if (node.type === 'ForOfStatement' || node.type === 'ForInStatement') {
    const left = node['left'] as AnyNode;
    const binding = left.type === 'VariableDeclaration'
      ? (left['declarations'] as AnyNode[])[0]?.['id'] as AnyNode | undefined
      : left;
    if (binding?.type === 'Identifier' && binding.end - binding.start <= 40) {
      const name = source.slice(binding.start, binding.end);
      return generated('graph.eachBinding', 'Pour chaque ' + name, { binding: name });
    }
    return node.type === 'ForInStatement'
      ? generated('graph.eachKey', 'Pour chaque clé')
      : generated('graph.eachItem', 'Pour chaque élément');
  }
  const test = expressionLabel(node['test'] as AnyNode | null, source);
  return test ?? generated('graph.scriptRepetitions', 'Répétitions selon le script');
}

function agent(node: AnyNode, prompt: AnyNode | undefined, options: AnyNode | undefined, source: string): GraphNode {
  const label = literalText(property(options, 'label'));
  const model = literalText(property(options, 'model'));
  const dw = property(options, 'dw');
  // Behind a spread, an inherited dw.executor could still win over the alias.
  const declared = literalText(property(dw, 'executor') ?? (literalEntries(dw) ? property(dw, EXECUTOR_ALIAS) : undefined));
  const executor = declared === undefined ? undefined : canonicalExecutorId(declared);
  const effort = literalEffort(property(options, 'effort'));
  const isolation = literalText(property(options, 'isolation'));
  const mode = literalText(property(property(dw, 'permissions'), 'mode'));
  const access = PERMISSION_MODES.find((known) => known === mode);
  const spread = prompt?.type === 'SpreadElement' || options?.type === 'SpreadElement';
  const objects = options === undefined || spread ? undefined : agentObjects(options);
  const preview = prompt && !spread && literalText(prompt) === undefined ? previewParts(prompt) : undefined;
  const settings = {
    ...(label === undefined ? {} : { label }),
    ...(model === undefined ? {} : { model }),
    ...(executor === undefined ? {} : { executor }),
    ...(effort === undefined ? {} : { effort }),
    ...(isolation === undefined ? {} : { isolation }),
    ...(access === undefined ? {} : { access }),
    ...(objects === undefined ? {} : { objects }),
    ...(prompt === undefined || spread ? {} : { prompt: { ...range(prompt), ...literalPrompt(prompt) } }),
    ...(preview ? { promptPreview: preview } : {}),
    ...(options === undefined
      ? prompt === undefined || spread ? {} : { options: optionsInsertion(node, prompt, source) }
      : spread ? {} : { options: range(options) }),
  };
  const intro = literalText(prompt) ?? (preview?.[0] && 'text' in preview[0] ? preview[0].text : undefined);
  const opening = intro?.trim().split(/\s+/).slice(0, 6).join(' ');
  const computed = label ? undefined : computedLabel(property(options, 'label'), source);
  // A bare variable says what changes between calls, the prompt says what they do.
  const fallback = property(options, 'label')
    ? generated('graph.agentComputed', 'Agent · nom calculé')
    : generated('graph.agent', 'Agent');
  const title: GraphLabel = label || (computed?.startsWith('{') && computed.endsWith('}') && opening ? `${opening} · ${computed}` : computed) || opening || fallback;
  return { ...item(node, 'agent', title), agent: settings };
}

/** `Audit ${file.path}` reads "Audit {path}": the name the author chose beats the
 * first words of the prompt, even when part of it is only known at run time. */
function computedLabel(node: AnyNode | undefined, source: string): string | undefined {
  if (!node) return undefined;
  const parts = stringParts(node) ?? (node.type === 'Identifier' || node.type === 'MemberExpression' ? [range(node)] : undefined);
  const title = parts?.map((part) => {
    if ('text' in part) return part.text;
    const name = /([\p{L}_$][\p{L}\p{N}_$]*)\s*$/u.exec(source.slice(part.start, part.end))?.[1];
    return name === undefined ? '…' : `{${name}}`;
  }).join('').replace(/\s+/g, ' ').trim();
  return title && title.length <= 120 ? title : undefined;
}

// This is a read-only preview. A + B stays one opaque expression unless
// one operand is definitely a string. Never turn a computed prompt into
// editable literal text or evaluate any part of a user's workflow.
function previewParts(node: AnyNode): PromptPart[] | undefined {
  const parts = stringParts(node);
  return parts && parts.some(part => 'text' in part && part.text.trim()) ? parts : undefined;
}

function stringParts(node: AnyNode, depth = 0): PromptPart[] | undefined {
  if (depth >= 32) return undefined;
  const text = literalText(node);
  if (text !== undefined) return [{ text }];
  if (node.type === 'CallExpression') return joinedParts(node, depth);
  if (node.type === 'TemplateLiteral') {
    const expressions = node['expressions'] as AnyNode[];
    if (expressions.length > 32) return undefined;
    const result: PromptPart[] = [];
    for (const [index, quasi] of (node['quasis'] as AnyNode[]).entries()) {
      const { cooked } = quasi['value'] as { cooked?: string };
      if (cooked === undefined) return undefined;
      if (cooked.length) result.push({ text: cooked });
      const expression = expressions[index];
      if (expression) result.push(range(expression));
    }
    return result;
  }
  if (node.type !== 'BinaryExpression' || node['operator'] !== '+') return undefined;
  const left = node['left'] as AnyNode;
  const right = node['right'] as AnyNode;
  const before = stringParts(left, depth + 1);
  const after = stringParts(right, depth + 1);
  if (!before && !after) return undefined;
  const parts = [...(before ?? [range(left)]), ...(after ?? [range(right)])];
  return parts.length > 65 ? undefined : parts;
}

/** Preview a list of prompt lines such as [context, "Review " + file].join('\n').
 * Only a literal array and a known separator give us stable boundaries. */
function joinedParts(node: AnyNode, depth: number): PromptPart[] | undefined {
  const member = node['callee'] as AnyNode;
  if (member.type !== 'MemberExpression' || member['computed'] || (member['property'] as AnyNode)['name'] !== 'join') return undefined;
  const array = member['object'] as AnyNode;
  if (array.type !== 'ArrayExpression') return undefined;
  const items = array['elements'] as (AnyNode | null)[];
  const args = node['arguments'] as AnyNode[];
  const separator = args.length === 0 ? ',' : literalText(args[0]);
  if (items.length > 32 || args.length > 1 || separator === undefined || separator.length > 64) return undefined;
  const parts: PromptPart[] = [];
  for (const [index, item] of items.entries()) {
    if (!item || item.type === 'SpreadElement') return undefined;
    if (index > 0 && separator.length > 0) parts.push({ text: separator });
    parts.push(...(stringParts(item, depth + 1) ?? [range(item)]));
    if (parts.length > 65) return undefined;
  }
  return parts;
}

function agentObjects(options: AnyNode): Record<string, EditableObject> | undefined {
  const root = editableObject(options);
  if (!root) return undefined;
  const result: Record<string, EditableObject> = { '': root };
  const dw = property(options, 'dw');
  const permissions = property(dw, 'permissions');
  for (const [path, node] of [
    ['dw', dw], ['dw.permissions', permissions], ['dw.permissions.tools', property(permissions, 'tools')],
  ] as const) {
    const editable = editableObject(node);
    if (editable && path === 'dw') exposeExecutor(editable.fields);
    if (editable) result[path] = editable;
  }
  return result;
}

/** A client edits dw.executor in place, whichever name the script gives it. */
function exposeExecutor(fields: EditableObject['fields']): void {
  const field = fields['executor'] ?? fields[EXECUTOR_ALIAS];
  if (!field) return;
  if (!fields['executor']) delete fields[EXECUTOR_ALIAS];
  fields['executor'] = field.text === undefined ? field : { ...field, text: canonicalExecutorId(field.text) };
}

function literalEffort(node: AnyNode | undefined): string | number | undefined {
  return node?.type === 'Literal' && typeof node['value'] === 'number' ? node['value'] : literalText(node);
}

function editableObject(node: AnyNode | undefined): EditableObject | undefined {
  if (node?.type !== 'ObjectExpression') return undefined;
  const fields: EditableObject['fields'] = Object.create(null);
  const entries = node['properties'] as AnyNode[];
  for (const entry of entries) {
    if (entry.type !== 'Property' || entry['method'] || entry['shorthand'] || entry['kind'] !== 'init') return undefined;
    const key = entry['key'] as AnyNode;
    const name = !entry['computed'] && key.type === 'Identifier' ? key['name'] : literalText(key);
    if (typeof name !== 'string' || Object.hasOwn(fields, name)) return undefined;
    const value = entry['value'] as AnyNode;
    const list = value.type === 'ArrayExpression' ? (value['elements'] as (AnyNode | null)[]).map((element) => literalText(element ?? undefined)) : undefined;
    fields[name] = {
      ...range(value), ...literalPrompt(value),
      ...(list !== undefined && list.every((item): item is string => item !== undefined) ? { list } : {}),
    };
  }
  return { fields, appendAt: entries.at(-1)?.end ?? node.end - 1, hasFields: entries.length > 0 };
}

function optionsInsertion(call: AnyNode, prompt: AnyNode, source: string): SourceRange & { insert: true } {
  const closing = call.end - 1;
  const tokens = tokenizer(source.slice(prompt.end, closing), { ecmaVersion: 'latest' });
  const comma = [...tokens].find((token) => token.type.label === ',');
  const start = comma === undefined ? closing : prompt.end + comma.start;
  return { start, end: start, insert: true };
}

function item(node: AnyNode, kind: Kind, label: GraphLabel, children: GraphNode[] = [], detail?: GraphLabel): GraphNode {
  const locale = currentLocale();
  const originalTitle = typeof label === 'string' ? label : label.original;
  const originalDetail = typeof detail === 'string' || detail === undefined ? detail : detail.original;
  const title = typeof label === 'string' ? label : translate(locale, label.key, label.params);
  const localizedDetail = typeof detail === 'string' || detail === undefined
    ? detail
    : translate(locale, detail.key, detail.params);
  return {
    id: graphNodeId(kind, node),
    kind,
    title,
    ...(typeof label === 'string' ? {} : {
      originalTitle,
      titleKey: label.key,
      ...(label.params === undefined ? {} : { titleParams: label.params }),
      locale,
    }),
    line: node.loc?.start.line ?? 1,
    children,
    ...(localizedDetail === undefined ? {} : { detail: localizedDetail }),
    ...(typeof detail === 'string' || detail === undefined ? {} : {
      originalDetail: originalDetail!,
      detailKey: detail.key,
      ...(detail.params === undefined ? {} : { detailParams: detail.params }),
      locale,
    }),
  };
}

function range(node: AnyNode): SourceRange {
  return { start: node.start, end: node.end };
}

function literalPrompt(node: AnyNode): { text?: string } {
  const text = literalText(node);
  return text === undefined ? {} : { text };
}
