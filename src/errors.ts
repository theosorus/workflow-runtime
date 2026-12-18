import {
  PUBLIC_ERROR_CODES,
  currentLocale,
  isLanguage,
  isMessageOrigin,
  isMessageParams,
  localizeDescriptor,
  type Language,
  type LocalizedDescriptor,
  type MessageOrigin,
  type MessageParams,
} from './i18n.js';

export const ERROR_CODES = PUBLIC_ERROR_CODES;
export type ErrorCode = (typeof ERROR_CODES)[number];
const knownCodes: ReadonlySet<string> = new Set(ERROR_CODES);

export function isErrorCode(code: unknown): code is ErrorCode {
  return typeof code === 'string' && knownCodes.has(code);
}

export type ScriptErrorKind = 'Error' | 'TypeError' | 'RangeError';
export interface Diagnostic extends LocalizedDescriptor {}

export interface WorkflowErrorOptions {
  name?: string;
  kind?: ScriptErrorKind;
  cause?: unknown;
  messageKey?: string;
  params?: MessageParams;
  origin?: MessageOrigin;
  locale?: Language;
}

export class WorkflowError extends Error implements Diagnostic {
  readonly code: ErrorCode;
  readonly kind: ScriptErrorKind;
  readonly localizedMessage: string;
  readonly messageKey?: string;
  readonly params?: MessageParams;
  readonly origin: MessageOrigin;
  readonly locale: Language;

  constructor(code: ErrorCode, message: string, options: WorkflowErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.code = code;
    this.kind = options.kind ?? 'Error';
    this.name = options.name ?? (this.kind === 'Error' ? 'WorkflowError' : this.kind);
    const localized = localizeDescriptor({
      code,
      message,
      ...(options.messageKey === undefined ? {} : { messageKey: options.messageKey }),
      ...(options.params === undefined ? {} : { params: options.params }),
    }, options.locale ?? currentLocale(), options.origin ?? 'runtime');
    this.localizedMessage = localized.localizedMessage;
    if (localized.messageKey !== undefined) this.messageKey = localized.messageKey;
    if (localized.params !== undefined) this.params = localized.params;
    this.origin = localized.origin;
    this.locale = localized.locale;
  }
}

export class BudgetExceededError extends WorkflowError {
  constructor(spent: number, total: number) {
    super('BUDGET_EXCEEDED', `token budget exceeded: ${spent} of ${total} output tokens spent`, {
      name: 'WorkflowBudgetExceededError',
      params: { spent, total },
    });
  }
}

export class AgentCapError extends WorkflowError {
  constructor(max: number) {
    super('AGENT_CAP', `agent cap reached: a run may start at most ${max} agents`, {
      name: 'WorkflowAgentCapError',
      params: { max },
    });
  }
}

export interface ScriptIssue extends Diagnostic {
  code: ErrorCode;
  line?: number;
  column?: number;
}

export type ScriptIssueOptions = Partial<Omit<ScriptIssue, 'code' | 'message'>>;

export function createScriptIssue(
  code: ErrorCode,
  message: string,
  options: ScriptIssueOptions = {},
): ScriptIssue {
  const { line, column, ...descriptor } = options;
  return {
    ...localizeDescriptor({ code, message, ...descriptor }, descriptor.locale ?? currentLocale(), descriptor.origin ?? 'runtime'),
    code,
    ...(line === undefined ? {} : { line }),
    ...(column === undefined ? {} : { column }),
  };
}

export class ScriptLoadError extends WorkflowError {
  readonly issues: ScriptIssue[];
  readonly filename: string;

  constructor(filename: string, issues: ScriptIssue[], options: WorkflowErrorOptions = {}) {
    const localizedIssues = issues.map((issue) => ({
      ...issue,
      ...localizeDescriptor(issue, issue.locale ?? options.locale ?? currentLocale(), issue.origin ?? 'runtime'),
    }));
    const first = issues[0];
    const where = (issue: ScriptIssue) => issue.line === undefined ? filename : `${filename}:${issue.line}:${(issue.column ?? 0) + 1}`;
    const lines = issues.map((issue) => `${where(issue)} ${issue.message}`);
    super(first?.code ?? 'SCRIPT_SYNTAX', `workflow script rejected:\n${lines.join('\n')}`, {
      name: 'ScriptLoadError',
      messageKey: 'error.scriptLoad',
      params: { count: issues.length },
      ...options,
    });
    this.issues = localizedIssues;
    this.filename = filename;
  }
}

export interface ErrorInfo extends Diagnostic {
  name: string;
  kind: ScriptErrorKind;
}

export function errorInfo(value: unknown): ErrorInfo {
  if (value instanceof WorkflowError) {
    return {
      name: value.name,
      message: value.message,
      code: value.code,
      kind: value.kind,
      localizedMessage: value.localizedMessage,
      ...(value.messageKey === undefined ? {} : { messageKey: value.messageKey }),
      ...(value.params === undefined ? {} : { params: value.params }),
      origin: value.origin,
      locale: value.locale,
    };
  }
  if (value !== null && typeof value === 'object') {
    try {
      const record = value as {
        name?: unknown;
        message?: unknown;
        code?: unknown;
        localizedMessage?: unknown;
        messageKey?: unknown;
        params?: unknown;
        origin?: unknown;
        locale?: unknown;
      };
      const name = typeof record.name === 'string' ? record.name : 'Error';
      const message = typeof record.message === 'string' ? record.message : safeString(value);
      const code = typeof record.code === 'string' ? record.code : undefined;
      const kind: ScriptErrorKind = name === 'TypeError' || name === 'RangeError' ? name : 'Error';
      if (record.localizedMessage !== undefined && typeof record.localizedMessage !== 'string') throw new Error('invalid localizedMessage');
      if (record.messageKey !== undefined && typeof record.messageKey !== 'string') throw new Error('invalid messageKey');
      if (record.params !== undefined && !isMessageParams(record.params)) throw new Error('invalid params');
      if (record.origin !== undefined && !isMessageOrigin(record.origin)) throw new Error('invalid origin');
      if (record.locale !== undefined && !isLanguage(record.locale)) throw new Error('invalid locale');
      return {
        name,
        message,
        kind,
        ...(code === undefined ? {} : { code }),
        ...(typeof record.localizedMessage === 'string' ? { localizedMessage: record.localizedMessage } : {}),
        ...(typeof record.messageKey === 'string' ? { messageKey: record.messageKey } : {}),
        ...(record.params === undefined ? {} : { params: record.params }),
        ...(record.origin === undefined ? {} : { origin: record.origin }),
        ...(record.locale === undefined ? {} : { locale: record.locale }),
      };
    } catch {
      return { name: 'Error', message: '[unreadable error]', kind: 'Error' };
    }
  }
  return { name: 'Error', message: safeString(value), kind: 'Error' };
}

export function resolveLanguage(value: unknown): Language {
  if (isLanguage(value)) return value;
  const printable = typeof value === 'string' ? value : safeString(value);
  throw new WorkflowError('INVALID_LANGUAGE', `unsupported language: ${printable}`, {
    messageKey: 'error.invalidLanguage',
    params: { value: printable },
  });
}

function safeString(value: unknown): string {
  try {
    return String(value);
  } catch {
    return '[unprintable value]';
  }
}
