import { WorkflowError } from '../errors.js';
import type { MessageParams } from '../i18n.js';
import type { AgentPermissions, Effort, EffortLevel, JsonSchema, ToolLists } from '../executor/types.js';
import { canonicalExecutorId, DW_KEYS, EXECUTOR_ALIAS, PERMISSION_KEYS, TOOL_KEYS } from '../script/dw-options.js';

/** agent() options after validation. `dw` holds our extensions (D19). */
export interface AgentOptions {
  label?: string;
  phase?: string;
  schema?: JsonSchema;
  model?: string;
  effort?: Effort;
  isolation?: 'worktree';
  agentType?: string;
  /** Silence, in ms, before an attempt is restarted (Claude Code option). */
  stallMs?: number;
  dw: {
    executor?: string;
    permissions: AgentPermissions;
    skills?: string[];
    mcpServers?: string[];
  };
}

const EFFORT_LEVELS: readonly EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max'];
/** Largest delay a Node timer accepts. */
const MAX_TIMER_MS = 2_147_483_647;

/**
 * Validates agent() options. Claude Code options keep their meaning; unknown
 * top-level keys are ignored (Claude Code may add options), while unknown
 * keys under `dw` are errors (that namespace is ours).
 */
export function parseAgentOptions(raw: unknown): AgentOptions {
  if (raw === undefined || raw === null) return { dw: { permissions: { mode: 'write' } } };
  if (typeof raw !== 'object' || Array.isArray(raw)) throw invalid('agent() options must be an object', 'TypeError', 'runtime.options.object');
  const o = raw as Record<string, unknown>;
  const out: AgentOptions = { dw: parseDw(o['dw']) };

  const label = optionalText(o['label']);
  if (label !== undefined) out.label = label;
  const phase = optionalText(o['phase']);
  if (phase !== undefined) out.phase = phase;

  const model = o['model'];
  if (model !== undefined && model !== null) {
    if (typeof model !== 'string' || model === '') throw invalid('agent({model}) must be a non-empty string', 'Error', 'runtime.options.model');
    out.model = model;
  }

  // Claude Code accepts the five levels or an integer; anything else falls
  // back to the default effort instead of failing.
  const effort = o['effort'];
  if (typeof effort === 'string' && (EFFORT_LEVELS as readonly string[]).includes(effort)) out.effort = effort as EffortLevel;
  else if (typeof effort === 'number' && Number.isInteger(effort)) out.effort = effort;

  const isolation = o['isolation'];
  if (isolation !== undefined && isolation !== null) {
    if (isolation === 'remote') throw invalid("agent({isolation:'remote'}) is not available", 'Error', 'runtime.options.isolationRemote');
    if (isolation !== 'worktree') throw invalid(`agent({isolation}) only accepts 'worktree', got ${JSON.stringify(isolation)}`, 'Error', 'runtime.options.isolation', { value: JSON.stringify(isolation) ?? String(isolation) });
    out.isolation = 'worktree';
  }

  const agentType = o['agentType'];
  if (agentType !== undefined && agentType !== null) {
    if (typeof agentType !== 'string' || agentType === '') throw invalid('agent({agentType}) must be a non-empty string', 'Error', 'runtime.options.agentType');
    out.agentType = agentType;
  }

  // Like effort, a value Claude Code could not use leaves the default in place.
  const stallMs = o['stallMs'];
  if (typeof stallMs === 'number' && Number.isFinite(stallMs) && stallMs >= 1) {
    out.stallMs = Math.min(Math.round(stallMs), MAX_TIMER_MS);
  }

  const schema = o['schema'];
  if (schema !== undefined && schema !== null) out.schema = schema as JsonSchema;

  return out;
}

function parseDw(raw: unknown): AgentOptions['dw'] {
  if (raw === undefined || raw === null) return { permissions: { mode: 'write' } };
  if (typeof raw !== 'object' || Array.isArray(raw)) throw invalid('agent({dw}) must be an object', 'TypeError', 'runtime.options.dwObject');
  const dw = raw as Record<string, unknown>;
  rejectUnknown(dw, DW_KEYS, 'dw', [EXECUTOR_ALIAS]);
  const out: AgentOptions['dw'] = { permissions: parsePermissions(dw['permissions']) };
  // dw.harness is another name of dw.executor, which wins when both are set (D21).
  const name = dw['executor'] === undefined ? EXECUTOR_ALIAS : 'executor';
  const executor = dw[name];
  if (executor !== undefined) {
    if (typeof executor !== 'string' || executor === '') throw invalid(`dw.${name} must be the id of a registered executor`, 'Error', 'runtime.options.executorId', { name });
    out.executor = canonicalExecutorId(executor);
  }
  for (const key of ['skills', 'mcpServers'] as const) {
    const list = dw[key];
    if (list === undefined) continue;
    if (!Array.isArray(list) || !list.every((name: unknown) => typeof name === 'string' && name.length > 0)) {
      throw invalid(`dw.${key} must be an array of names`, 'Error', 'runtime.options.names', { key });
    }
    out[key] = [...(list as string[])];
  }
  return out;
}

function parsePermissions(raw: unknown): AgentPermissions {
  if (raw === undefined) return { mode: 'write' };
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw invalid('dw.permissions must be an object', 'TypeError', 'runtime.options.permissionsObject');
  const p = raw as Record<string, unknown>;
  rejectUnknown(p, PERMISSION_KEYS, 'dw.permissions');
  const mode = p['mode'] ?? 'write';
  if (mode !== 'read-only' && mode !== 'write') throw invalid(`dw.permissions.mode must be 'read-only' or 'write', got ${JSON.stringify(mode)}`, 'Error', 'runtime.options.mode', { value: JSON.stringify(mode) ?? String(mode) });
  const out: AgentPermissions = { mode };
  if (p['tools'] !== undefined) out.tools = parseTools(p['tools']);
  return out;
}

function parseTools(raw: unknown): ToolLists {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw invalid('dw.permissions.tools must be an object', 'TypeError', 'runtime.options.toolsObject');
  const t = raw as Record<string, unknown>;
  rejectUnknown(t, TOOL_KEYS, 'dw.permissions.tools');
  const out: ToolLists = {};
  for (const key of TOOL_KEYS) {
    const list = t[key];
    if (list === undefined) continue;
    if (!Array.isArray(list) || !list.every((name) => typeof name === 'string' && name !== '')) {
      throw invalid(`dw.permissions.tools.${key} must be an array of tool names`, 'Error', 'runtime.options.toolNames', { key });
    }
    out[key] = [...(list as string[])];
  }
  return out;
}

function rejectUnknown(object: Record<string, unknown>, known: readonly string[], where: string, aliases: readonly string[] = []): void {
  for (const key of Object.keys(object)) {
    if (!known.includes(key) && !aliases.includes(key)) {
      throw invalid(`unknown option ${where}.${key} (known: ${known.join(', ')})`, 'Error', 'runtime.options.unknown', { where, key, known: known.join(', ') });
    }
  }
}

function optionalText(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  return typeof value === 'string' ? value : String(value);
}

function invalid(message: string, kind: 'Error' | 'TypeError' = 'Error', messageKey?: string, params: MessageParams = {}): WorkflowError {
  return new WorkflowError('INVALID_OPTION', message, { kind, ...(messageKey === undefined ? {} : { messageKey }), params });
}

/** Default label: the first 60 characters of the prompt, whitespace collapsed. */
export function defaultLabel(prompt: string): string {
  return prompt.replace(/\s+/g, ' ').trim().slice(0, 60);
}
