/**
 * Abstract tool vocabulary of `dw.permissions.tools` (D6). A name is matched
 * case-insensitively against these abstract tools (so 'Read' and 'read' are
 * the same tool); any other name is passed to the harness as a native tool
 * name, unchanged (for example an MCP tool).
 */

export const ABSTRACT_TOOLS = [
  'read',
  'grep',
  'glob',
  'list',
  'webfetch',
  'websearch',
  'edit',
  'write',
  'bash',
  'task',
  'todo',
  'skill',
  'notebook',
] as const;

export type AbstractTool = (typeof ABSTRACT_TOOLS)[number];

/**
 * Tools that cannot change files or run commands. A read-only agent (D6)
 * gets these, and only these, on harnesses that can enforce it.
 */
export const READ_ONLY_TOOLS: readonly AbstractTool[] = ['read', 'grep', 'glob', 'list', 'webfetch', 'websearch'];

/** Harness spellings that mean an abstract tool. */
const ALIASES: Record<string, AbstractTool> = {
  todowrite: 'todo',
  agent: 'task',
  notebookedit: 'notebook',
};

export type ResolvedTool = { kind: 'abstract'; tool: AbstractTool; name: string } | { kind: 'native'; name: string };

export function resolveTool(name: string): ResolvedTool {
  const lower = name.toLowerCase();
  if ((ABSTRACT_TOOLS as readonly string[]).includes(lower)) return { kind: 'abstract', tool: lower as AbstractTool, name };
  const alias = Object.hasOwn(ALIASES, lower) ? ALIASES[lower] : undefined;
  if (alias !== undefined) return { kind: 'abstract', tool: alias, name };
  return { kind: 'native', name };
}

export function isReadOnlyTool(tool: AbstractTool): boolean {
  return READ_ONLY_TOOLS.includes(tool);
}

/** Non-empty allow list, or undefined when the call does not restrict tools. */
export function allowList(tools: { allow?: string[] } | undefined): string[] | undefined {
  const allow = tools?.allow;
  return allow !== undefined && allow.length > 0 ? allow : undefined;
}

export function denyList(tools: { deny?: string[] } | undefined): string[] {
  return tools?.deny ?? [];
}
