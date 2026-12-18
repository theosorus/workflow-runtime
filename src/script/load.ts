import { readFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { parse, type Program } from 'acorn';
import { ScriptLoadError, WorkflowError, createScriptIssue, resolveLanguage, type ScriptIssue } from '../errors.js';
import { currentLocale, withLocale, type Language } from '../i18n.js';
import { agentCalls, graphNodeId, isIdentifier, walk, type AnyNode } from './ast.js';
import { checkDwOptions } from './dw-options.js';
import { evaluateLiteral, position, validateMeta, type WorkflowMeta } from './meta.js';

export interface LoadedScript {
  meta: WorkflowMeta;
  /**
   * Source to run inside the async wrapper: the original text with the
   * `export` keyword of the meta declaration blanked out. Offsets and line
   * numbers are those of the original source.
   */
  body: string;
  source: string;
  /** Name used in stack traces and error messages. */
  filename: string;
  /** Absolute path, when the script was read from a file. */
  path?: string;
  /** Graph node id of each direct agent() call, by "line:column" (1-based line, 0-based column). */
  agentSites?: ReadonlyMap<string, string>;
}

export interface LoadScriptOptions {
  filename?: string;
  path?: string;
  /** Executor ids a literal dw.executor may name. Without it, ids are only checked when the agent starts. */
  knownExecutors?: readonly string[];
  locale?: Language;
}

export { scriptChildren, type AnyNode } from './ast.js';

/**
 * Parses a workflow script and checks it before any agent can run: pure
 * literal meta, no module loading, no clock or randomness, valid literal `dw`
 * options. All problems are reported at once in a ScriptLoadError.
 */
export function loadScript(source: string, options: LoadScriptOptions = {}): LoadedScript {
  return analyzeScript(source, options).script;
}

export function analyzeScript(source: string, options: LoadScriptOptions): { script: LoadedScript; program: Program } {
  return withLocale(options.locale === undefined ? currentLocale() : resolveLanguage(options.locale), () => analyzeScriptLocalized(source, options));
}

function analyzeScriptLocalized(source: string, options: LoadScriptOptions): { script: LoadedScript; program: Program } {
  const filename = options.filename ?? (options.path ? basename(options.path) : 'workflow.js');
  if (typeof source !== 'string') {
    throw new ScriptLoadError(filename, [createScriptIssue('SCRIPT_SYNTAX', 'the script must be a string', { messageKey: 'script.sourceString' })]);
  }

  let program: Program;
  try {
    program = parse(source, {
      ecmaVersion: 'latest',
      sourceType: 'module',
      allowReturnOutsideFunction: true,
      allowHashBang: true,
      locations: true,
    });
  } catch (error) {
    const loc = (error as { loc?: { line: number; column: number } }).loc;
    const message = error instanceof Error ? error.message.replace(/\s*\(\d+:\d+\)$/, '') : String(error);
    throw new ScriptLoadError(filename, [
      createScriptIssue('SCRIPT_SYNTAX', `syntax error: ${message} (workflow scripts are plain JavaScript, not TypeScript)`, {
        messageKey: 'script.syntax',
        params: { detail: message },
        ...(loc ? { line: loc.line, column: loc.column } : {}),
      }),
    ]);
  }

  const issues: ScriptIssue[] = [];
  let metaExport: AnyNode | undefined;
  let meta: WorkflowMeta | undefined;

  for (const statement of program.body as AnyNode[]) {
    if (statement.type === 'ExportNamedDeclaration') {
      const declaration = statement['declaration'] as AnyNode | null | undefined;
      const declarators = declaration?.type === 'VariableDeclaration' ? (declaration['declarations'] as AnyNode[]) : [];
      const isMeta = declarators.some((d) => (d['id'] as AnyNode).type === 'Identifier' && (d['id'] as AnyNode)['name'] === 'meta');
      if (!isMeta) {
        issues.push(createScriptIssue('UNSUPPORTED_EXPORT', 'only `export const meta = {...}` may be exported from a workflow script', { messageKey: 'script.unsupportedExport', ...position(statement) }));
        continue;
      }
      if (metaExport) {
        issues.push(createScriptIssue('UNSUPPORTED_EXPORT', 'meta is exported more than once', { messageKey: 'script.metaExportedTwice', ...position(statement) }));
        continue;
      }
      metaExport = statement;
      if (declaration?.['kind'] !== 'const') {
        issues.push(createScriptIssue('META_INVALID', 'meta must be declared with `export const meta = {...}`', { messageKey: 'script.metaDeclaration', ...position(statement) }));
      }
      if (declarators.length !== 1) {
        issues.push(createScriptIssue('UNSUPPORTED_EXPORT', 'the meta export must declare meta alone', { messageKey: 'script.metaAlone', ...position(statement) }));
      }
      const init = declarators.find((d) => (d['id'] as AnyNode)['name'] === 'meta')?.['init'] as AnyNode | null | undefined;
      if (!init) {
        issues.push(createScriptIssue('META_NOT_LITERAL', 'meta must be initialized with an object literal', { messageKey: 'script.metaObject', ...position(statement) }));
        continue;
      }
      if (init.type !== 'ObjectExpression') {
        issues.push(createScriptIssue('META_NOT_LITERAL', 'meta must be a pure object literal', { messageKey: 'script.metaPureObject', ...position(init) }));
        continue;
      }
      const before = issues.length;
      const value = evaluateLiteral(init, issues);
      if (issues.length === before) meta = validateMeta(value, init, issues);
    } else if (statement.type === 'ExportDefaultDeclaration' || statement.type === 'ExportAllDeclaration') {
      issues.push(createScriptIssue('UNSUPPORTED_EXPORT', 'only `export const meta = {...}` may be exported from a workflow script', { messageKey: 'script.unsupportedExport', ...position(statement) }));
    }
  }

  if (!metaExport) {
    issues.unshift(createScriptIssue('META_MISSING', 'a workflow script must start with `export const meta = { name, description }`', { messageKey: 'script.metaMissing' }));
  }

  checkBody(program, issues);
  checkDwOptions(program as unknown as AnyNode, issues, options.knownExecutors);

  if (issues.length > 0 || !meta || !metaExport) {
    throw new ScriptLoadError(filename, issues.length > 0 ? issues : [createScriptIssue('META_INVALID', 'invalid meta', { messageKey: 'script.metaInvalid' })]);
  }

  return { program, script: {
    meta,
    body: buildBody(source, metaExport),
    source,
    filename,
    ...(options.path ? { path: options.path } : {}),
    agentSites: new Map(agentCalls(program as unknown as AnyNode).flatMap(({ call }) => call.loc
      ? [[`${call.loc.start.line}:${call.loc.start.column}`, graphNodeId('agent', call)] as const] : [])),
  } };
}

type FileScriptOptions = Pick<LoadScriptOptions, 'knownExecutors' | 'locale'>;

export async function loadScriptFile(path: string, options: FileScriptOptions = {}): Promise<LoadedScript> {
  return (await analyzeScriptFile(path, options)).script;
}

export async function analyzeScriptFile(path: string, options: FileScriptOptions = {}): Promise<{ script: LoadedScript; program: Program }> {
  return withLocale(options.locale === undefined ? currentLocale() : resolveLanguage(options.locale), () => analyzeScriptFileLocalized(path, options));
}

async function analyzeScriptFileLocalized(path: string, options: FileScriptOptions): Promise<{ script: LoadedScript; program: Program }> {
  const absolute = resolve(path);
  let source: string;
  try {
    source = await readFile(absolute, 'utf8');
  } catch (error) {
    throw new WorkflowError('WORKFLOW_NOT_FOUND', `workflow script file not found: ${absolute}`, {
      cause: error,
      messageKey: 'script.fileNotFound',
      params: { path: absolute },
    });
  }
  return analyzeScript(source, { ...options, path: absolute, filename: absolute });
}

/**
 * Static checks on the whole program. The runtime shims catch the same
 * calls when they are reached through an alias; these checks only make the
 * common case fail before the run starts.
 */
function checkBody(program: Program, issues: ScriptIssue[]): void {
  walk(program as unknown as AnyNode, (node) => {
    switch (node.type) {
      case 'ImportDeclaration':
        issues.push(createScriptIssue('FORBIDDEN_MODULE', 'import declarations are not allowed: a workflow script cannot load modules', { messageKey: 'script.importDeclaration', ...position(node) }));
        break;
      case 'ImportExpression':
        issues.push(createScriptIssue('FORBIDDEN_MODULE', 'import() is not allowed: a workflow script cannot load modules', { messageKey: 'script.importExpression', ...position(node) }));
        break;
      case 'MetaProperty':
        if ((node['meta'] as AnyNode)['name'] === 'import') {
          issues.push(createScriptIssue('FORBIDDEN_MODULE', 'import.meta is not available in workflow scripts', { messageKey: 'script.importMeta', ...position(node) }));
        }
        break;
      case 'CallExpression': {
        const callee = node['callee'] as AnyNode;
        if (isIdentifier(callee, 'require')) {
          issues.push(createScriptIssue('FORBIDDEN_MODULE', 'require() is not allowed: a workflow script cannot load modules', { messageKey: 'script.require', ...position(node) }));
        } else if (isIdentifier(callee, 'Date')) {
          issues.push(createScriptIssue('NONDETERMINISTIC', 'Date() returns the current time and is not available; pass timestamps through args', { messageKey: 'script.dateCall', ...position(node) }));
        }
        break;
      }
      case 'NewExpression': {
        const args = node['arguments'] as AnyNode[];
        if (isIdentifier(node['callee'] as AnyNode, 'Date') && args.length === 0) {
          issues.push(createScriptIssue('NONDETERMINISTIC', 'new Date() without arguments reads the clock and is not available; pass timestamps through args', { messageKey: 'script.newDate', ...position(node) }));
        }
        break;
      }
      case 'MemberExpression': {
        const object = node['object'] as AnyNode;
        if (isIdentifier(object, 'Date') && isProperty(node, 'now')) {
          issues.push(createScriptIssue('NONDETERMINISTIC', 'Date.now() reads the clock and is not available; pass timestamps through args', { messageKey: 'script.dateNow', ...position(node) }));
        } else if (isIdentifier(object, 'Math') && isProperty(node, 'random')) {
          issues.push(createScriptIssue('NONDETERMINISTIC', 'Math.random() is not available; pass randomness through args or vary prompts by index', { messageKey: 'script.mathRandom', ...position(node) }));
        }
        break;
      }
      default:
        break;
    }
  });
}

function isProperty(member: AnyNode, name: string): boolean {
  const property = member['property'] as AnyNode;
  if (!member['computed']) return isIdentifier(property, name);
  return property.type === 'Literal' && property['value'] === name;
}

/**
 * Blanks the `export` keyword of the meta declaration (and a hashbang line)
 * with spaces, keeping newlines, so that the body can run inside a function
 * while every line and column stays where it was.
 */
function buildBody(source: string, metaExport: AnyNode): string {
  const declaration = metaExport['declaration'] as AnyNode;
  let body = source.slice(0, metaExport.start) + blank(source.slice(metaExport.start, declaration.start)) + source.slice(declaration.start);
  if (body.startsWith('#!')) {
    const end = body.indexOf('\n');
    body = blank(end === -1 ? body : body.slice(0, end)) + (end === -1 ? '' : body.slice(end));
  }
  return body;
}

function blank(text: string): string {
  return text.replace(/[^\r\n]/g, ' ');
}
