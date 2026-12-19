import { execFile } from 'node:child_process';
import { addAbortListener } from 'node:events';
import { promisify } from 'node:util';
import { errorInfo, resolveLanguage, WorkflowError } from '../errors.js';
import { currentLocale, harnessEnvironment, withLocale, type Language } from '../i18n.js';
import { CodexAppServer, rpcObject, waitForCodex } from './codex-api.js';
import { codexProfile } from './codex-profile.js';
import { initializeCodex } from './codex.js';
import { openCodeProfile } from './opencode-profile.js';
import type { BuiltinExecutorId, HarnessConfiguration, ProfileProvider } from './profile.js';

export type CatalogExecutor = Exclude<BuiltinExecutorId, 'fake'>;

export interface CatalogModel {
  id: string;
  name?: string;
  provider?: string;
  description?: string;
  isDefault?: true;
}

const ANTHROPIC_API_URL = 'https://api.anthropic.com';
const OPENAI_API_URL = 'https://api.openai.com/v1';
const execFileAsync = promisify(execFile);

/** Discovers picker entries without starting an agent turn or sending a prompt. */
export async function discoverModels(
  executor: CatalogExecutor,
  configuration: HarnessConfiguration | undefined,
  signal: AbortSignal,
  locale: Language = currentLocale(),
): Promise<CatalogModel[]> {
  const resolved = locale === undefined ? currentLocale() : resolveLanguage(locale);
  return withLocale(resolved, () => discoverModelsLocalized(executor, configuration, signal));
}

async function discoverModelsLocalized(
  executor: CatalogExecutor,
  configuration: HarnessConfiguration | undefined,
  signal: AbortSignal,
): Promise<CatalogModel[]> {
  const provider = configuration?.executors[executor]?.provider;
  try {
    signal.throwIfAborted();
    let models: CatalogModel[];
    switch (executor) {
      case 'claude-code':
        models = provider?.baseURL !== undefined || provider?.apiKey !== undefined
          ? await providerModels(provider, ANTHROPIC_API_URL, true, signal)
          : await claudeModels(signal);
        break;
      case 'codex':
        models = provider?.baseURL !== undefined || provider?.apiKey !== undefined
          ? await providerModels(provider, OPENAI_API_URL, false, signal)
          : await codexModels(provider, signal);
        break;
      case 'opencode': {
        const providerId = provider?.id;
        models = provider?.baseURL !== undefined && providerId !== undefined
          ? (await providerModels(provider, provider.baseURL, provider.adapter === 'anthropic', signal))
            .map((model) => ({ ...model, id: `${providerId}/${model.id}`, provider: provider.name ?? providerId }))
          : await openCodeModels(provider, signal);
        break;
      }
    }
    return cleanModels(models, provider?.apiKey);
  } catch (error) {
    if (signal.aborted) {
      if (signal.reason instanceof WorkflowError) throw signal.reason;
      if (errorInfo(signal.reason).name === 'TimeoutError') {
        throw new WorkflowError('RUN_TIMEOUT', 'La recherche de modèles a dépassé son délai.', { messageKey: 'model.timeout' });
      }
      throw new WorkflowError('ABORTED', 'La recherche de modèles a été interrompue.', { messageKey: 'model.aborted' });
    }
    if (error instanceof WorkflowError) throw error;
    const harness = { 'claude-code': 'Claude Code', codex: 'Codex', opencode: 'OpenCode' }[executor];
    if (errorInfo(error).code === 'ENOENT') {
      throw new WorkflowError('CAPABILITY', `L’exécutable ${harness} est introuvable dans le PATH.`, {
        messageKey: 'model.executableMissing', params: { harness },
      });
    }
    // A harness can include its config, tokens, or response body in diagnostics.
    throw new WorkflowError('CAPABILITY', `Impossible de lire le catalogue ${harness}. Vérifie la connexion dans le harnais puis réessaie.`, {
      messageKey: 'model.catalogUnreadable', params: { harness }, cause: error,
    });
  }
}

async function claudeModels(signal: AbortSignal): Promise<CatalogModel[]> {
  const { query } = await import('@anthropic-ai/claude-agent-sdk');
  signal.throwIfAborted();
  async function* noPrompt() {}
  const abortController = new AbortController();
  const listener = addAbortListener(signal, () => abortController.abort(signal.reason));
  try {
    const handle = query({
      prompt: noPrompt(),
      options: { abortController, settingSources: ['user'], strictMcpConfig: true, mcpServers: {},
        ...(process.env.DW_LANG === undefined ? {} : { env: harnessEnvironment({ ...process.env }) }),
        persistSession: false, tools: [], settings: { disableAllHooks: true } },
    });
    try {
      const rows = await handle.supportedModels();
      const recommended = rows.find((row) => row.value === 'default')?.resolvedModel;
      const entries = rows.filter((row) => row.value !== 'default');
      // Older SDKs return aliases. Keep the aliases supported by the executor.
      const mapped = entries.map((row): CatalogModel => {
        const id = row.resolvedModel ?? row.value;
        return { id, name: row.displayName, description: row.description,
          ...(id === recommended ? { isDefault: true } : {}) };
      });
      if (recommended !== undefined && !mapped.some(({ id }) => id === recommended)) {
        mapped.unshift({ id: recommended, isDefault: true });
      }
      return mapped;
    } finally {
      handle.close();
    }
  } finally {
    listener[Symbol.dispose]();
  }
}

async function codexModels(provider: ProfileProvider | undefined, signal: AbortSignal): Promise<CatalogModel[]> {
  const profile = codexProfile(provider, undefined, true);
  const server = new CodexAppServer('codex', process.cwd(), harnessEnvironment({ ...process.env, ...profile.env }), false, () => {}, profile.overrides);
  try {
    await initializeCodex(server, signal);
    const models: CatalogModel[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      signal.throwIfAborted();
      const reply = await waitForCodex(server.request('model/list', {
        includeHidden: false, limit: 100, ...(cursor === undefined ? {} : { cursor }),
      }), signal);
      models.push(...readEntries(reply['data'], (value) => {
        const row = rpcObject(value);
        const id = nonEmpty(row['model']) ?? nonEmpty(row['id']);
        if (id === undefined || row['hidden'] === true) return undefined;
        const name = nonEmpty(row['displayName']);
        const description = nonEmpty(row['description']);
        return { id, ...(name === undefined ? {} : { name }), ...(description === undefined ? {} : { description }),
          ...(row['isDefault'] === true ? { isDefault: true } : {}) };
      }));
      cursor = nextCursor(reply['nextCursor'], cursors);
    } while (cursor !== undefined);
    return models;
  } finally {
    await server.close();
  }
}

async function openCodeModels(provider: ProfileProvider | undefined, signal: AbortSignal): Promise<CatalogModel[]> {
  const profile = openCodeProfile(provider, undefined, false);
  const env = harnessEnvironment({ ...process.env, ...profile.env });
  if (profile.config !== undefined) env['OPENCODE_CONFIG_CONTENT'] = JSON.stringify(profile.config);
  const { stdout } = await execFileAsync('opencode', ['models', '--verbose'],
    { env, encoding: 'utf8', signal, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024 });
  const lines = stdout.split(/\r?\n/);
  const models: CatalogModel[] = [];
  for (let index = 0; index < lines.length; index++) {
    const id = lines[index]?.trim() ?? '';
    const match = /^([\w.-]+)\/[^\s]+$/u.exec(id);
    if (match?.[1] === undefined) continue;

    // OpenCode 1.x prints the ID, then a pretty-printed model object. Only
    // expose the picker label, never the transport's options or headers.
    let name: string | undefined;
    if (lines[index + 1] === '{') {
      const end = lines.indexOf('}', index + 2);
      if (end !== -1) {
        try { name = nonEmpty(rpcObject(JSON.parse(lines.slice(index + 1, end + 1).join('\n')))['name']); }
        catch { /* Older metadata formats still give us the model ID. */ }
        index = end;
      }
    }
    if (provider?.id !== undefined && match[1] !== provider.id) continue;
    models.push({ id, provider: provider?.name ?? match[1], ...(name === undefined ? {} : { name }) });
  }
  return models;
}

async function providerModels(
  provider: ProfileProvider,
  fallbackURL: string,
  anthropic: boolean,
  signal: AbortSignal,
): Promise<CatalogModel[]> {
  const url = new URL(provider.baseURL ?? fallbackURL);
  const path = url.pathname.replace(/\/+$/u, '');
  if (path.endsWith('/models')) {
    url.pathname = path;
  } else {
    const version = anthropic ? path.replace(/\/v1$/u, '') + '/v1' : path || '/v1';
    url.pathname = version + '/models';
  }
  const headers: Record<string, string> = { accept: 'application/json' };
  if (anthropic) headers['anthropic-version'] = '2023-06-01';
  if (provider.apiKey !== undefined) {
    if (anthropic && provider.apiKeyMode !== 'bearer') headers['x-api-key'] = provider.apiKey;
    else headers['authorization'] = `Bearer ${provider.apiKey}`;
  }

  const models: CatalogModel[] = [];
  const cursors = new Set<string>();
  if (anthropic) url.searchParams.set('limit', '100');
  while (true) {
    signal.throwIfAborted();
    let response: Response;
    try {
      response = await fetch(url.href, { method: 'GET', headers, signal, redirect: 'error' });
    } catch {
      throw new WorkflowError('CAPABILITY', 'Impossible de joindre l’endpoint du catalogue. Vérifie son URL et sa disponibilité.', { messageKey: 'model.endpointUnreachable' });
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      if (response.status === 401 || response.status === 403) {
        throw new WorkflowError('NOT_AUTHORIZED', `Le fournisseur refuse l’accès au catalogue (HTTP ${response.status}). Vérifie sa connexion.`, {
          messageKey: 'model.catalogUnauthorized', params: { status: response.status },
        });
      }
      if (response.status === 404 || response.status === 405) {
        throw new WorkflowError('CAPABILITY', `L’endpoint n’expose pas de catalogue de modèles (HTTP ${response.status}).`, {
          messageKey: 'model.catalogUnsupported', params: { status: response.status },
        });
      }
      throw new WorkflowError('CAPABILITY', `Le catalogue du fournisseur est indisponible (HTTP ${response.status}).`, {
        messageKey: 'model.catalogUnavailable', params: { status: response.status },
      });
    }
    const reply = rpcObject(await response.json().catch(() => undefined));
    models.push(...readEntries(reply['data'], (value) => {
      const row = rpcObject(value);
      const id = nonEmpty(row['id']);
      if (id === undefined) return undefined;
      const name = nonEmpty(row['display_name']) ?? nonEmpty(row['name']);
      const description = nonEmpty(row['description']);
      return { id, ...(name === undefined ? {} : { name }), ...(description === undefined ? {} : { description }) };
    }));
    if (!anthropic || reply['has_more'] !== true) return models;
    const cursor = nextCursor(reply['last_id'], cursors);
    if (cursor === undefined) throw invalidCatalog();
    url.searchParams.set('after_id', cursor);
  }
}

function readEntries(raw: unknown, model: (row: unknown) => CatalogModel | undefined): CatalogModel[] {
  if (!Array.isArray(raw)) throw invalidCatalog();
  return raw.flatMap((row) => {
    const mapped = model(row);
    return mapped === undefined ? [] : [mapped];
  });
}

function nextCursor(raw: unknown, seen: Set<string>): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const cursor = nonEmpty(raw);
  if (cursor === undefined || seen.has(cursor)) throw invalidCatalog();
  seen.add(cursor);
  return cursor;
}

function invalidCatalog(): WorkflowError {
  return new WorkflowError('CAPABILITY', 'Le fournisseur a renvoyé un catalogue de modèles illisible.', { messageKey: 'model.invalidCatalog' });
}

function nonEmpty(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function cleanModels(models: readonly CatalogModel[], secret: string | undefined): CatalogModel[] {
  const unique = new Map<string, CatalogModel>();
  const safe = (value: string): string => (secret === undefined ? value : value.replaceAll(secret, '[masqué]'))
    // Keep remote control characters outside terminal output and picker labels.
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim();
  for (const { id, name, provider, description, isDefault } of models) {
    if (id === '' || /[\s\p{Cc}\p{Cf}]/u.test(id) || (secret !== undefined && id.includes(secret))) continue;
    const previous = unique.get(id);
    if (previous !== undefined) {
      if (isDefault) previous.isDefault = true;
      continue;
    }
    unique.set(id, { id, ...(name === undefined ? {} : { name: safe(name) }),
      ...(provider === undefined ? {} : { provider: safe(provider) }),
      ...(description === undefined ? {} : { description: safe(description) }),
      ...(isDefault === undefined ? {} : { isDefault }) });
  }
  return [...unique.values()];
}
