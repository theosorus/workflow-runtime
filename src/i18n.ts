import { AsyncLocalStorage } from 'node:async_hooks';
import { en } from './i18n/en.js';
import { fr, type MessageKey } from './i18n/fr.js';

export type Language = 'fr' | 'en';
export type MessageOrigin = 'runtime' | 'harness' | 'script' | 'user';
export type MessagePrimitive = string | number | boolean | null;
export type MessageParams = Record<string, MessagePrimitive>;

export interface LocalizedDescriptor {
  message: string;
  code?: string;
  localizedMessage?: string;
  messageKey?: string;
  params?: MessageParams;
  origin?: MessageOrigin;
  locale?: Language;
}

export const DEFAULT_LANGUAGE: Language = 'fr';
export const PUBLIC_ERROR_CODES = [
  'SCRIPT_SYNTAX', 'META_MISSING', 'META_NOT_LITERAL', 'META_INVALID', 'FORBIDDEN_MODULE',
  'UNSUPPORTED_EXPORT', 'NONDETERMINISTIC', 'INVALID_ARGUMENT', 'INVALID_OPTION',
  'HARNESS_NOT_ALLOWED', 'INVALID_SCHEMA', 'STRUCTURED_OUTPUT', 'AGENT_STALLED', 'ITEM_CAP', 'AGENT_CAP',
  'BUDGET_EXCEEDED', 'WORKFLOW_NESTING', 'WORKFLOW_NOT_FOUND', 'UNKNOWN_EXECUTOR',
  'NO_EXECUTOR', 'NOT_AUTHORIZED', 'CAPABILITY', 'WORKTREE', 'JOURNAL_NOT_FOUND',
  'JOURNAL_FORMAT', 'JOURNAL_LOCKED', 'JOURNAL_MODE_MISMATCH', 'JOURNAL_IO',
  'INVALID_RUN_OPTIONS', 'SCRIPT_ERROR', 'OUTPUT_NOT_SERIALIZABLE', 'RUN_TIMEOUT',
  'STOP_UNCONFIRMED', 'ABORTED', 'OUTPUT_SCHEMA_REJECTED', 'USAGE_LIMIT', 'AUTH',
  'BILLING', 'MODEL', 'PROVIDER', 'CONTEXT', 'CONTENT_FILTER', 'OUTPUT_LENGTH',
  'MAX_TURNS', 'HARNESS', 'AGENT_ERROR', 'INVALID_ARGS', 'INVALID_LANGUAGE',
  'PARTIAL_FAILURE', 'EVENT_OUTPUT_FAILED', 'EXECUTOR_PROTOCOL', 'EXECUTOR_EXCEPTION',
  'APPROVAL_DENIED', 'APPROVAL_REPLY_FAILED', 'API_RETRY', 'EFFORT_IGNORED',
  'USAGE_INCOMPLETE', 'USAGE_LIMIT_WARNING', 'PERMISSION_GAP', 'EEXIST', 'ENOENT',
] as const;

const storage = new AsyncLocalStorage<Language>();
const catalogs: Record<Language, Readonly<Record<string, string>>> = { fr, en };

export function currentLocale(): Language {
  return storage.getStore() ?? DEFAULT_LANGUAGE;
}

export function withLocale<T>(locale: Language, callback: () => T): T {
  return storage.run(locale, callback);
}

export function isLanguage(value: unknown): value is Language {
  return value === 'fr' || value === 'en';
}

export function isMessageOrigin(value: unknown): value is MessageOrigin {
  return value === 'runtime' || value === 'harness' || value === 'script' || value === 'user';
}

export function isMessageParams(value: unknown): value is MessageParams {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.values(value).every((entry) => entry === null || ['string', 'boolean'].includes(typeof entry)
    || (typeof entry === 'number' && Number.isFinite(entry)));
}

export function catalogFor(locale: Language): Readonly<Record<string, string>> {
  return catalogs[locale];
}

export function hasMessage(key: string, locale: Language = currentLocale()): boolean {
  return Object.hasOwn(catalogs[locale], key);
}

export function t(key: MessageKey, params: MessageParams = {}, locale: Language = currentLocale()): string {
  return translate(locale, key, params);
}

export function translate(locale: Language, key: string, params: MessageParams = {}): string {
  const resolved = resolveMessage(key, locale);
  return resolved === undefined ? key : interpolate(resolved.text, resolved.locale, params, key);
}

export function plural(value: number, base: string, params: MessageParams = {}, locale: Language = currentLocale()): string {
  const category = new Intl.PluralRules(localeTag(locale)).select(value);
  const categorized = `${base}.${category}`;
  const key = hasMessage(categorized, locale) || hasMessage(categorized, 'fr') ? categorized : `${base}.other`;
  return translate(locale, key, { ...params, count: value });
}

export function localeTag(locale: Language): string {
  return locale === 'fr' ? 'fr-FR' : 'en-US';
}

export function harnessEnvironment<T extends Record<string, string | undefined>>(environment: T): T {
  const copy: Record<string, string | undefined> = { ...environment };
  delete copy['DW_LANG'];
  return copy as T;
}

export function localizeDescriptor<T extends LocalizedDescriptor>(
  value: T,
  locale: Language = currentLocale(),
  origin: MessageOrigin = value.origin ?? 'runtime',
): T & { localizedMessage: string; origin: MessageOrigin; locale: Language } {
  const localized = resolveDescriptor(value, locale, origin);
  return {
    ...value,
    localizedMessage: localized.text,
    ...(value.messageKey === undefined ? {} : { messageKey: value.messageKey }),
    ...(value.params === undefined ? {} : { params: { ...value.params } }),
    origin,
    locale: localized.locale,
  };
}

export function displayMessage(value: LocalizedDescriptor, locale: Language = currentLocale()): string {
  return resolveDescriptor(value, locale, value.origin ?? 'runtime').text;
}

interface ResolvedDescriptor {
  text: string;
  key: string | undefined;
  locale: Language;
}

function resolveDescriptor(value: LocalizedDescriptor, locale: Language, origin: MessageOrigin): ResolvedDescriptor {
  const current = resolveCandidates(value, locale, origin);
  if (current !== undefined) return current;
  if (value.localizedMessage !== undefined && value.locale === locale) {
    return { text: value.localizedMessage, key: value.messageKey, locale };
  }
  const french = locale === 'fr' ? undefined : resolveCandidates(value, 'fr', origin);
  if (french !== undefined) return french;
  if (value.localizedMessage !== undefined && value.locale === 'fr') {
    return { text: value.localizedMessage, key: value.messageKey, locale: 'fr' };
  }
  const key = value.messageKey ?? value.code ?? 'message';
  return {
    text: `${translate(locale, 'origin.untranslated', { key })} ${value.message}`,
    key: value.messageKey,
    locale,
  };
}

function resolveCandidates(value: LocalizedDescriptor, locale: Language, origin: MessageOrigin): ResolvedDescriptor | undefined {
  const codeKey = value.code === undefined ? undefined : `error.${value.code}`;
  const keys = origin === 'runtime'
    ? [...new Set([value.messageKey, codeKey].filter((key): key is string => key !== undefined))]
    : [...(codeKey === undefined ? [] : [codeKey])];
  for (const key of keys) {
    const text = catalogs[locale][key];
    if (text !== undefined) {
      return {
        text: interpolate(text, locale, value.params ?? {}, key),
        key,
        locale,
      };
    }
  }
  return undefined;
}

function resolveMessage(key: string, locale: Language): { key: string; text: string; locale: Language } | undefined {
  const local = catalogs[locale][key];
  if (local !== undefined) return { key, text: local, locale };
  if (locale === 'fr') return undefined;
  const fallback = catalogs.fr[key];
  return fallback === undefined ? undefined : { key, text: fallback, locale: 'fr' };
}

function interpolate(template: string, locale: Language, params: MessageParams, key: string): string {
  return template.replace(/\{([A-Za-z0-9_.-]+)\}/g, (placeholder, name: string) => {
    if (!Object.hasOwn(params, name)) throw new Error(`Missing parameter ${name} for message ${key}`);
    const value = params[name];
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) throw new Error(`Invalid parameter ${name} for message ${key}`);
      return new Intl.NumberFormat(localeTag(locale)).format(value);
    }
    return value === null ? 'null' : String(value);
  });
}

export type { MessageKey };
