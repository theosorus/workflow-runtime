import type { ScriptIssue } from '../errors.js';
import { agentCalls, literalEntries, literalText, property, type AnyNode, type LiteralEntry } from './ast.js';
import { position } from './meta.js';

/** Fields of our namespace in agent() options (D19). `harness` is an alias of `executor` (D21). */
export const DW_KEYS = ['executor', 'permissions', 'skills', 'mcpServers'] as const;
export const EXECUTOR_ALIAS = 'harness';
export const PERMISSION_KEYS = ['mode', 'tools'] as const;
export const TOOL_KEYS = ['allow', 'deny'] as const;
export const PERMISSION_MODES = ['read-only', 'write'] as const;

const EXECUTOR_ID_ALIASES: ReadonlyMap<string, string> = new Map([['claude', 'claude-code']]);

/** Scripts may say "claude": everything past the options only sees the canonical id. */
export function canonicalExecutorId(id: string): string {
  return EXECUTOR_ID_ALIASES.get(id) ?? id;
}

const AGENT_FIELDS = ['label', 'phase', 'schema', 'model', 'effort', 'isolation', 'agentType'];
const EXECUTOR_WORDS = ['agent', 'cli', 'engine', 'provider', 'runner', 'runtime'];
const PERMISSION_WORDS = ['access', 'mode', 'readonly', 'sandbox'];

const READ_ONLY_EXAMPLE = 'permissions: { mode: "read-only" }';

/**
 * Reports the literal `dw` options agent() would refuse once the run has
 * started. Values the script computes are left to the runtime. Executor ids
 * are only checked against a list given by the caller: the API accepts
 * custom executors.
 */
export function checkDwOptions(program: AnyNode, issues: ScriptIssue[], knownExecutors?: readonly string[]): void {
  const report = (node: AnyNode, message: string) => {
    issues.push({ code: 'INVALID_OPTION', message, ...position(node) });
  };
  for (const { options } of agentCalls(program)) {
    const dw = property(options, 'dw');
    if (dw === undefined || (dw.type === 'Literal' && dw['value'] === null && dw['regex'] === undefined)) continue;
    if (isScalar(dw)) {
      report(dw, 'dw doit être un objet, par exemple dw: { executor: "codex" }.');
      continue;
    }
    const fields = literalEntries(dw);
    if (!fields) continue;
    for (const field of fields) {
      if (field.name !== EXECUTOR_ALIAS && !includes(DW_KEYS, field.name)) {
        report(field.key, unknownKey('dw', field.name, DW_KEYS, dwHint(field.name)));
      }
    }
    const executor = last(fields, 'executor') ?? last(fields, EXECUTOR_ALIAS);
    if (executor) checkExecutor(executor, knownExecutors, report);
    const permissions = last(fields, 'permissions');
    if (permissions) checkPermissions(permissions.value, report);
  }
}

type Report = (node: AnyNode, message: string) => void;

function checkExecutor({ name, value }: LiteralEntry, known: readonly string[] | undefined, report: Report): void {
  const id = literalText(value);
  if (id === undefined ? isScalar(value) && value.type !== 'TemplateLiteral' : id === '') {
    report(value, `dw.${name} doit être l’identifiant d’un harnais, par exemple "codex".`);
    return;
  }
  if (id === undefined || known === undefined || known.includes(canonicalExecutorId(id))) return;
  const available = known.filter((candidate) => candidate !== 'fake');
  const close = available.find((candidate) => letters(candidate) === letters(id)) ?? nearest(id, available);
  report(value, `harnais « ${id} » inconnu. ${close ? `Écris "${close}".` : `Harnais disponibles : ${available.join(', ')}.`}`);
}

function checkPermissions(permissions: AnyNode, report: Report): void {
  if (isScalar(permissions)) {
    report(permissions, `dw.permissions doit être un objet, par exemple ${READ_ONLY_EXAMPLE}.`);
    return;
  }
  const fields = literalEntries(permissions);
  if (!fields) return;
  for (const field of fields) {
    if (includes(PERMISSION_KEYS, field.name)) continue;
    const hint = field.name === 'allow' || field.name === 'deny' ? `Place « ${field.name} » dans dw.permissions.tools.` : undefined;
    report(field.key, unknownKey('dw.permissions', field.name, PERMISSION_KEYS, hint));
  }
  const mode = last(fields, 'mode')?.value;
  if (mode) {
    const text = literalText(mode);
    const invalid = text === undefined
      ? mode.type === 'Literal' && mode['value'] !== null : !includes(PERMISSION_MODES, text);
    if (invalid) {
      const given = text ?? String(mode['raw']);
      const intended = /^(ro|read|readonly|lectureseule)$/.test(letters(given)) ? 'Écris "read-only".' : undefined;
      report(mode, `dw.permissions.mode accepte "read-only" ou "write", pas "${given}".${intended ? ` ${intended}` : ''}`);
    }
  }
  const tools = last(fields, 'tools')?.value;
  if (!tools) return;
  if (isScalar(tools)) {
    report(tools, 'dw.permissions.tools doit être un objet, par exemple tools: { allow: ["read"] }.');
    return;
  }
  for (const field of literalEntries(tools) ?? []) {
    if (!includes(TOOL_KEYS, field.name)) report(field.key, unknownKey('dw.permissions.tools', field.name, TOOL_KEYS));
  }
}

function unknownKey(where: string, key: string, known: readonly string[], hint?: string): string {
  const close = hint === undefined ? nearest(key, known) : undefined;
  const suggestion = hint ?? (close ? `Écris ${where}.${close}.` : `Champs acceptés : ${known.join(', ')}.`);
  return `option ${where}.${key} inconnue. ${suggestion}`;
}

function dwHint(key: string): string | undefined {
  if (AGENT_FIELDS.includes(key)) return `Place « ${key} » directement dans les options de agent(), à côté de dw.`;
  const word = letters(key);
  if (PERMISSION_WORDS.includes(word)) return `Écris dw: { ${READ_ONLY_EXAMPLE} }.`;
  if (word === 'tool' || word === 'tools' || word === 'allow' || word === 'deny') return 'Écris dw: { permissions: { tools: { allow: ["read"] } } }.';
  if (word.startsWith('mcp') || word === 'servers') return 'Écris dw.mcpServers.';
  if (EXECUTOR_WORDS.includes(word)) return 'Écris dw.executor pour choisir le harnais.';
  return undefined;
}

/** A value that can never be an object: string, number, boolean, null, template or array. */
function isScalar(node: AnyNode): boolean {
  return node.type === 'Literal' || node.type === 'TemplateLiteral' || node.type === 'ArrayExpression';
}

function last(fields: LiteralEntry[], name: string): LiteralEntry | undefined {
  return fields.findLast((field) => field.name === name);
}

function includes(list: readonly string[], value: string): boolean {
  return list.includes(value);
}

function letters(text: string): string {
  return text.toLowerCase().replace(/[^a-z]/g, '');
}

/** Closest name within two edits, for typos only. */
function nearest(text: string, candidates: readonly string[]): string | undefined {
  let best: { name: string; distance: number } | undefined;
  for (const name of candidates) {
    const distance = editDistance(text.toLowerCase(), name.toLowerCase());
    if (distance <= Math.min(2, Math.floor(name.length / 3)) && (best === undefined || distance < best.distance)) best = { name, distance };
  }
  return best?.name;
}

function editDistance(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 2) return Number.POSITIVE_INFINITY;
  let row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(next[j - 1]! + 1, row[j]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    row = next;
  }
  return row[b.length]!;
}
