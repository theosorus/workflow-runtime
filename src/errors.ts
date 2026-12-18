/**
 * Stable error codes. Clients (CLI, app) switch on `code`, never on messages.
 */
const ERROR_CODES = [
  // Script loading (before the run starts)
  'SCRIPT_SYNTAX',
  'META_MISSING',
  'META_NOT_LITERAL',
  'META_INVALID',
  'FORBIDDEN_MODULE',
  'UNSUPPORTED_EXPORT',
  'NONDETERMINISTIC',
  // Primitive misuse inside a script
  'INVALID_ARGUMENT',
  'INVALID_OPTION',
  'HARNESS_NOT_ALLOWED',
  'INVALID_SCHEMA',
  'STRUCTURED_OUTPUT',
  'AGENT_STALLED',
  'ITEM_CAP',
  'AGENT_CAP',
  'BUDGET_EXCEEDED',
  'WORKFLOW_NESTING',
  'WORKFLOW_NOT_FOUND',
  // Executors, authorization (D5) and capabilities
  'UNKNOWN_EXECUTOR',
  'NO_EXECUTOR',
  'NOT_AUTHORIZED',
  'CAPABILITY',
  'WORKTREE',
  // Journal (D15)
  'JOURNAL_NOT_FOUND',
  'JOURNAL_FORMAT',
  'JOURNAL_LOCKED',
  'JOURNAL_MODE_MISMATCH',
  'JOURNAL_IO',
  // Run level
  'INVALID_RUN_OPTIONS',
  'SCRIPT_ERROR',
  'OUTPUT_NOT_SERIALIZABLE',
  'RUN_TIMEOUT',
  'STOP_UNCONFIRMED',
  'ABORTED',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];
const knownCodes: ReadonlySet<string> = new Set(ERROR_CODES);

export function isErrorCode(code: unknown): code is ErrorCode {
  return typeof code === 'string' && knownCodes.has(code);
}

/** Which JS error constructor a script sees when this error crosses into the VM. */
export type ScriptErrorKind = 'Error' | 'TypeError' | 'RangeError';

export interface WorkflowErrorOptions {
  name?: string;
  kind?: ScriptErrorKind;
  cause?: unknown;
}

export class WorkflowError extends Error {
  readonly code: ErrorCode;
  readonly kind: ScriptErrorKind;

  constructor(code: ErrorCode, message: string, options: WorkflowErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.code = code;
    this.kind = options.kind ?? 'Error';
    this.name = options.name ?? (this.kind === 'Error' ? 'WorkflowError' : this.kind);
  }
}

/** Same name as in Claude Code, so scripts that inspect `err.name` keep working. */
export class BudgetExceededError extends WorkflowError {
  constructor(spent: number, total: number) {
    super('BUDGET_EXCEEDED', `token budget exceeded: ${spent} of ${total} output tokens spent`, {
      name: 'WorkflowBudgetExceededError',
    });
  }
}

/** Same name as in Claude Code. */
export class AgentCapError extends WorkflowError {
  constructor(max: number) {
    super('AGENT_CAP', `agent cap reached: a run may start at most ${max} agents`, {
      name: 'WorkflowAgentCapError',
    });
  }
}

export interface ScriptIssue {
  code: ErrorCode;
  message: string;
  /** 1-based line, when known. */
  line?: number;
  /** 0-based column, when known. */
  column?: number;
}

/** Raised before the run starts: the script is rejected as a whole. */
export class ScriptLoadError extends WorkflowError {
  readonly issues: ScriptIssue[];
  readonly filename: string;

  constructor(filename: string, issues: ScriptIssue[]) {
    const first = issues[0];
    const where = (issue: ScriptIssue) =>
      issue.line === undefined ? filename : `${filename}:${issue.line}:${(issue.column ?? 0) + 1}`;
    const lines = issues.map((issue) => `${where(issue)} ${issue.message}`);
    super(first?.code ?? 'SCRIPT_SYNTAX', `workflow script rejected:\n${lines.join('\n')}`, {
      name: 'ScriptLoadError',
    });
    this.issues = issues;
    this.filename = filename;
  }
}

/** Plain description of an error, safe to hand to the VM or to serialize. */
export interface ErrorInfo {
  name: string;
  message: string;
  code?: string;
  kind: ScriptErrorKind;
}

/**
 * Reads name, message and code from any thrown value, including errors that
 * come from another realm (the script VM), where `instanceof Error` is false.
 */
export function errorInfo(value: unknown): ErrorInfo {
  if (value instanceof WorkflowError) {
    return { name: value.name, message: value.message, code: value.code, kind: value.kind };
  }
  if (value !== null && typeof value === 'object') {
    try {
      const record = value as { name?: unknown; message?: unknown; code?: unknown };
      const name = typeof record.name === 'string' ? record.name : 'Error';
      const message = typeof record.message === 'string' ? record.message : safeString(value);
      const code = typeof record.code === 'string' ? record.code : undefined;
      const kind: ScriptErrorKind = name === 'TypeError' || name === 'RangeError' ? name : 'Error';
      return code === undefined ? { name, message, kind } : { name, message, code, kind };
    } catch {
      return { name: 'Error', message: '[unreadable error]', kind: 'Error' };
    }
  }
  return { name: 'Error', message: safeString(value), kind: 'Error' };
}

function safeString(value: unknown): string {
  try {
    return String(value);
  } catch {
    return '[unprintable value]';
  }
}
