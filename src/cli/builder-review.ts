import { ScriptLoadError, createScriptIssue, type ScriptIssue } from '../errors.js';
import { currentLocale, withLocale, type Language, type MessageParams } from '../i18n.js';
import { BUILTIN_EXECUTOR_IDS } from '../executor/configuration.js';
import { agentCalls, isIdentifier, literalEntries, literalText, property, walk, type AnyNode } from '../script/ast.js';
import { canonicalizeHarnessOptions } from '../script/canonical.js';
import { canonicalExecutorId } from '../script/dw-options.js';
import { analyzeScript } from '../script/load.js';
import { position } from '../script/meta.js';

/** A harness the workflow may run on, and the models the client knows for it. */
export interface BuilderHarness {
  id: string;
  models?: string[];
  defaultModel?: string;
}

export interface ProposalReview {
  /** Canonical source. Absent when the runtime refuses to load the script. */
  script?: string;
  issues: ScriptIssue[];
}

/**
 * Checks a script written by the builder. Beyond the loader's own checks it
 * reports what would only show later: a model the harness does not offer,
 * and runtime settings placed where agent() ignores them.
 */
export function reviewProposal(source: string, harnesses: readonly BuilderHarness[], defaultExecutor?: string,
  allowed?: readonly string[], project?: { git: boolean }, locale: Language = currentLocale()): ProposalReview {
  return withLocale(locale, () => reviewProposalLocalized(source, harnesses, defaultExecutor, allowed, project));
}

function reviewProposalLocalized(source: string, harnesses: readonly BuilderHarness[], defaultExecutor?: string,
  allowed?: readonly string[], project?: { git: boolean }): ProposalReview {
  let script: string;
  let program: AnyNode;
  try {
    const options = { filename: 'proposition.js', knownExecutors: BUILTIN_EXECUTOR_IDS, locale: currentLocale() };
    analyzeScript(source, options);
    script = canonicalizeHarnessOptions(source);
    program = analyzeScript(script, options).program as unknown as AnyNode;
  } catch (error) {
    if (!(error instanceof ScriptLoadError)) throw error;
    return { issues: error.issues };
  }

  const issues: ScriptIssue[] = [];
  const report = (node: AnyNode, message: string, messageKey: string, params: MessageParams = {}) => {
    issues.push(createScriptIssue('INVALID_OPTION', message, { messageKey, params, ...position(node) }));
  };
  for (const promise of parallelPromises(program)) {
    report(promise, 'parallel() reçoit ici une promesse : l’agent démarre avant la barrière et le run échoue. '
      + 'Passe une fonction par branche : () => agent(…), ou items.map((x) => () => agent(…)).', 'builder.review.parallelPromises');
  }
  for (const { call, options } of agentCalls(program)) {
    const isolation = property(options, 'isolation');
    if (project?.git === false && isolation !== undefined && literalText(isolation) === 'worktree') {
      report(isolation, 'isolation: "worktree" demande un dépôt Git, et le dossier du projet n’en est pas un. Retire isolation. '
        + 'Si l’utilisateur tient à un worktree, dis-lui dans message de choisir le dépôt concerné comme dossier du projet.', 'builder.review.worktree');
    }
    if (allowed !== undefined) {
      const choices = allowed.map((id) => `"${id}"`).join(', ');
      const executorNode = property(property(options, 'dw'), 'executor');
      const declared = literalText(executorNode);
      const forbid = (node: AnyNode, message: string, messageKey: string, params: MessageParams = {}) => {
        issues.push(createScriptIssue('HARNESS_NOT_ALLOWED', message, { messageKey, params, ...position(node) }));
      };
      if (declared === undefined) {
        const key = executorNode ? 'builder.review.computedHarness' : 'builder.review.missingHarness';
        forbid(executorNode ?? call, executorNode
          ? `Le harnais de cet agent est calculé. Écris dw: { executor: … } en toutes lettres, parmi ${choices}.`
          : `Cet agent ne précise pas son harnais. Ajoute dw: { executor: … } parmi ${choices}.`, key, { choices });
      } else if (!allowed.includes(canonicalExecutorId(declared))) {
        forbid(executorNode!, `Le harnais « ${declared} » n’a pas été choisi par l’utilisateur. Utilise ${choices}.`, 'builder.review.excludedHarness', { harness: declared, choices });
      }
    }
    for (const { name, key } of literalEntries(options) ?? []) {
      if (name === 'harness' || name === 'executor') report(key, `« ${name} » est ignoré à cet endroit. Écris dw: { executor: "…" }.`, 'builder.review.ignoredHarness', { name });
      if (name === 'permissions') report(key, '« permissions » est ignoré à cet endroit. Écris dw: { permissions: { mode: "…" } }.', 'builder.review.ignoredPermissions');
    }
    const modelNode = property(options, 'model');
    const model = literalText(modelNode);
    if (modelNode === undefined || model === undefined) continue;
    const dw = property(options, 'dw');
    const executorNode = property(dw, 'executor');
    // A computed harness cannot be matched with a list of models.
    if (executorNode ? literalText(executorNode) === undefined : dw !== undefined && !literalEntries(dw)) continue;
    const id = executorNode ? canonicalExecutorId(literalText(executorNode)!) : defaultExecutor;
    const models = harnesses.find((harness) => harness.id === id)?.models ?? [];
    if (models.length > 0 && !models.includes(model)) {
      report(modelNode, `le modèle « ${model} » n’est pas proposé par ${id}. Utilise un identifiant exact de la liste ou retire model.`, 'builder.review.model', { model, harness: id ?? '' });
    }
  }
  return { script, issues };
}

/** Branches given to parallel() as calls instead of functions: the runtime refuses them at run time. */
function parallelPromises(program: AnyNode): AnyNode[] {
  const found: AnyNode[] = [];
  walk(program, (node) => {
    if (node.type !== 'CallExpression' || !isIdentifier(node['callee'] as AnyNode, 'parallel')) return;
    const branches = (node['arguments'] as AnyNode[] | undefined)?.[0];
    if (branches?.type === 'ArrayExpression') {
      for (const element of (branches['elements'] as (AnyNode | null)[]) ?? []) {
        if (element && (element.type === 'CallExpression' || element.type === 'AwaitExpression')) found.push(element);
      }
      return;
    }
    const callee = branches?.type === 'CallExpression' ? branches['callee'] as AnyNode : undefined;
    const method = callee?.type === 'MemberExpression' && callee['computed'] !== true ? callee['property'] as AnyNode : undefined;
    if (!method || !isIdentifier(method, 'map')) return;
    const mapper = (branches!['arguments'] as AnyNode[] | undefined)?.[0];
    const body = mapper && (mapper.type === 'ArrowFunctionExpression' || mapper.type === 'FunctionExpression') ? mapper['body'] as AnyNode : undefined;
    if (body?.type === 'CallExpression') found.push(body);
  });
  return found;
}
