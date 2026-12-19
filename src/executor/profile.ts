import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { WorkflowError } from '../errors.js';
import type { MessageParams } from '../i18n.js';
import { canonicalJson, sha256 } from '../runtime/hash.js';
import { resolveTool } from './tools.js';
import type { AgentPermissions, CallPlanInput, PermissionMode, ToolLists } from './types.js';

export const HARNESS_CONFIG_ENV = 'DW_HARNESS_CONFIG';

export type BuiltinExecutorId = 'fake' | 'claude-code' | 'codex' | 'opencode';

export interface ProfileProvider {
  id?: string;
  name?: string;
  baseURL?: string;
  apiKey?: string;
  apiKeyMode?: 'api-key' | 'bearer';
  adapter?: 'openai-compatible' | 'openai' | 'anthropic';
  models?: string[];
}

export type ProfileMcpServer =
  | { command: string; args?: string[]; env?: Record<string, string> }
  | { url: string; headers?: Record<string, string> };

export interface ProfileSkill { name: string; path: string }

export interface HarnessProfile {
  provider?: ProfileProvider;
  permissions?: { mode?: PermissionMode; tools?: ToolLists };
  skills?: ProfileSkill[];
  mcpServers?: Record<string, ProfileMcpServer>;
}

export interface HarnessConfiguration {
  version: 1;
  /** Client-provided, non-secret revision, e.g. when a credential is changed. */
  revision?: string;
  executors: Partial<Record<Exclude<BuiltinExecutorId, 'fake'>, HarnessProfile>>;
}

export interface ProfileSelection {
  skills?: readonly string[];
  mcpServers?: readonly string[];
}

export interface PreparedAgentProfile {
  prompt: string;
  permissions: AgentPermissions;
  fingerprint?: string;
  mcpServers?: Record<string, ProfileMcpServer>;
  mcpRemoved?: boolean;
}

/** Error messages deliberately omit provided values. */
export function readHarnessConfiguration(raw?: string): HarnessConfiguration | undefined {
  if (raw === undefined) return undefined;
  let input: unknown;
  try { input = JSON.parse(raw) as unknown; }
  catch { throw invalid(`${HARNESS_CONFIG_ENV} doit contenir du JSON valide`, 'profile.envInvalidJson', { env: HARNESS_CONFIG_ENV }); }
  const root = object(input, HARNESS_CONFIG_ENV, ['version', 'executors', 'revision']);
  if (root['version'] !== 1) throw invalid(`${HARNESS_CONFIG_ENV}.version doit valoir 1`, 'profile.envVersion', { env: HARNESS_CONFIG_ENV });
  const map = object(root['executors'], 'executors', ['claude-code', 'codex', 'opencode']);
  const executors: HarnessConfiguration['executors'] = {};
  for (const id of ['claude-code', 'codex', 'opencode'] as const) {
    if (map[id] === undefined) continue;
    const profile = object(map[id], id, ['provider', 'permissions', 'skills', 'mcpServers']);
    const provider = profile['provider'] === undefined ? undefined : parseProvider(profile['provider']);
    if (id === 'opencode' && provider !== undefined && provider.id === undefined) {
      throw invalid('Le fournisseur OpenCode requiert un identifiant', 'profile.opencodeProviderId');
    }
    if (id === 'codex' && provider?.adapter === 'anthropic') {
      throw invalid('Un fournisseur Codex personnalisé doit exposer une API Responses', 'profile.codexResponsesApi');
    }
    executors[id] = {
      ...(provider === undefined ? {} : { provider }),
      ...(profile['permissions'] === undefined ? {} : { permissions: parsePermissions(profile['permissions']) }),
      ...(profile['skills'] === undefined ? {} : { skills: parseSkills(profile['skills']) }),
      ...(profile['mcpServers'] === undefined ? {} : { mcpServers: parseMcpServers(profile['mcpServers']) }),
    };
  }
  const revision = optionalText(root['revision'], 'revision');
  return { version: 1, executors, ...(revision === undefined ? {} : { revision }) };
}

export function applyProfile(
  input: CallPlanInput & { prompt: string },
  selection: ProfileSelection,
  profile: HarnessProfile | undefined,
  revision: string | undefined,
): PreparedAgentProfile {
  const permissions = restrictPermissions(input.permissions, profile?.permissions);
  const allSkills = new Map(profile?.skills?.map((skill) => [skill.name, skill]));
  const skills = select(selection.skills, allSkills, 'skill', 'profile.skillUnavailable').map(([name, skill]) => [name, readSkill(skill)] as const);
  const allServers = profile?.mcpServers;
  const managedMcp = allServers !== undefined || selection.mcpServers !== undefined;
  const requested = select(selection.mcpServers, new Map(Object.entries(allServers ?? {})), 'serveur MCP', 'profile.mcpUnavailable');
  const mcpRemoved = permissions.mode === 'read-only' && requested.length > 0;
  const mcpServers: Record<string, ProfileMcpServer> | undefined = managedMcp
    ? Object.fromEntries(mcpRemoved ? [] : requested)
    : undefined;
  const provider = profile?.provider;
  const block = skills.map(([name, content]) => `## Skill configuré : ${name}\n\n${content}`).join('\n\n');
  const fingerprint = profile === undefined && !managedMcp && selection.skills === undefined
    ? undefined
    : sha256(canonicalJson({
      revision,
      provider: provider && {
        id: provider.id, name: provider.name, baseURL: provider.baseURL, adapter: provider.adapter,
        models: provider.models, apiKey: provider.apiKey !== undefined, apiKeyMode: provider.apiKeyMode,
      },
      skills: skills.map(([name, content]) => [name, sha256(content)]),
      // Secret values never enter the journal or its deterministic hash.
      mcpServers: mcpServers && Object.fromEntries(Object.entries(mcpServers).map(([name, server]) => [
        name, 'command' in server
          ? { command: server.command, args: server.args, env: Object.keys(server.env ?? {}).sort() }
          : { url: server.url, headers: Object.keys(server.headers ?? {}).sort() },
      ])),
    }));
  return {
    prompt: block ? `${input.prompt}\n\n# Instructions locales sélectionnées\n\n${block}` : input.prompt,
    permissions,
    ...(fingerprint === undefined ? {} : { fingerprint }),
    ...(mcpServers === undefined ? {} : { mcpServers }),
    ...(mcpRemoved ? { mcpRemoved } : {}),
  };
}

function select<T>(names: readonly string[] | undefined, configured: Map<string, T>, category: string, key: 'profile.skillUnavailable' | 'profile.mcpUnavailable'): [string, T][] {
  if (names === undefined) return [...configured];
  return [...new Set(names)].map((name) => {
    const value = configured.get(name);
    if (value === undefined) throw new WorkflowError('CAPABILITY', `Le ${category} « ${name} » n’est pas disponible dans le profil du harnais`, { messageKey: key, params: { name } });
    return [name, value];
  });
}

function readSkill(skill: ProfileSkill): string {
  try {
    const path = statSync(skill.path).isDirectory() ? join(skill.path, 'SKILL.md') : skill.path;
    const stat = statSync(path);
    if (!stat.isFile()) throw new Error();
    return readFileSync(path, 'utf8');
  } catch {
    throw new WorkflowError('CAPABILITY', `Impossible de lire le fichier du skill « ${skill.name} »`, { messageKey: 'profile.skillUnreadable', params: { name: skill.name } });
  }
}

export function restrictPermissions(input: AgentPermissions, ceiling: HarnessProfile['permissions']): AgentPermissions {
  if (ceiling === undefined) return input;
  const mode = ceiling.mode === 'read-only' ? 'read-only' : input.mode;
  const requested = input.tools?.allow;
  const permitted = ceiling.tools?.allow;
  const canonical = (name: string) => {
    const tool = resolveTool(name);
    return tool.kind === 'abstract' ? tool.tool : name;
  };
  const keys = new Set(permitted?.map(canonical));
  const allow = permitted === undefined ? requested : requested === undefined
    ? permitted : requested.filter((tool) => keys.has(canonical(tool)));
  const deny = [...new Set([...(input.tools?.deny ?? []), ...(ceiling.tools?.deny ?? [])])];
  return {
    mode,
    ...(allow === undefined && deny.length === 0 ? {} : {
      tools: { ...(allow === undefined ? {} : { allow }), ...(deny.length === 0 ? {} : { deny }) },
    }),
  };
}

function parseProvider(raw: unknown): ProfileProvider {
  const value = object(raw, 'provider', ['id', 'name', 'baseURL', 'apiKey', 'apiKeyMode', 'adapter', 'models']);
  const id = optionalText(value['id'], 'provider.id');
  const name = optionalText(value['name'], 'provider.name');
  const apiKey = optionalText(value['apiKey'], 'provider.apiKey');
  const apiKeyMode = value['apiKeyMode'];
  const adapter = value['adapter'];
  if (id !== undefined && !/^[\w.-]+$/.test(id)) throw invalid('Identifiant de fournisseur invalide', 'profile.providerIdInvalid');
  if (apiKeyMode !== undefined && apiKeyMode !== 'api-key' && apiKeyMode !== 'bearer') throw invalid('provider.apiKeyMode invalide', 'profile.apiKeyModeInvalid');
  if (adapter !== undefined && adapter !== 'openai-compatible' && adapter !== 'openai' && adapter !== 'anthropic') {
    throw invalid('provider.adapter invalide', 'profile.adapterInvalid');
  }
  const baseURL = value['baseURL'] === undefined ? undefined : url(value['baseURL'], 'provider.baseURL');
  return {
    ...(id === undefined ? {} : { id }),
    ...(name === undefined ? {} : { name }),
    ...(baseURL === undefined ? {} : { baseURL }),
    ...(apiKey === undefined ? {} : { apiKey }),
    ...(apiKeyMode === undefined ? {} : { apiKeyMode }),
    ...(adapter === undefined ? {} : { adapter }),
    ...(value['models'] === undefined ? {} : { models: list(value['models'], 'provider.models') }),
  };
}

function parsePermissions(raw: unknown): NonNullable<HarnessProfile['permissions']> {
  const value = object(raw, 'permissions', ['mode', 'tools']);
  const mode = value['mode'];
  if (mode !== undefined && mode !== 'read-only' && mode !== 'write') throw invalid('permissions.mode invalide', 'profile.permissionsModeInvalid');
  const rawTools = value['tools'];
  const tools = rawTools === undefined ? undefined : object(rawTools, 'permissions.tools', ['allow', 'deny']);
  return {
    ...(mode === undefined ? {} : { mode }),
    ...(tools === undefined ? {} : { tools: {
      ...(tools['allow'] === undefined ? {} : { allow: list(tools['allow'], 'permissions.tools.allow') }),
      ...(tools['deny'] === undefined ? {} : { deny: list(tools['deny'], 'permissions.tools.deny') }),
    } }),
  };
}

function parseSkills(raw: unknown): ProfileSkill[] {
  if (!Array.isArray(raw)) throw invalid('skills doit contenir une liste', 'profile.skillsNotList');
  const seen = new Set<string>();
  return raw.map((entry: unknown) => {
    const value = object(entry, 'skill', ['name', 'path']);
    const name = requiredText(value['name'], 'skill.name');
    const path = requiredText(value['path'], 'skill.path');
    if (seen.has(name)) throw invalid('Chaque skill doit avoir un nom unique', 'profile.skillNameDuplicate');
    seen.add(name);
    return { name, path };
  });
}

function parseMcpServers(raw: unknown): Record<string, ProfileMcpServer> {
  const map = object(raw, 'mcpServers');
  return Object.fromEntries(Object.entries(map).map(([name, entry]) => {
    if (!/^[\w-]+$/.test(name)) throw invalid('Nom de serveur MCP invalide', 'profile.mcpNameInvalid');
    const value = object(entry, `mcpServers.${name}`, ['command', 'args', 'env', 'url', 'headers']);
    if (value['command'] !== undefined) {
      if (value['url'] !== undefined || value['headers'] !== undefined) throw invalid('Un serveur MCP utilise une commande ou une URL', 'profile.mcpCommandOrUrl');
      return [name, {
        command: requiredText(value['command'], 'mcp.command'),
        ...(value['args'] === undefined ? {} : { args: list(value['args'], 'mcp.args', true) }),
        ...(value['env'] === undefined ? {} : { env: stringMap(value['env'], 'mcp.env') }),
      }];
    }
    if (value['env'] !== undefined || value['args'] !== undefined) throw invalid('Un serveur MCP distant utilise des en-têtes HTTP', 'profile.mcpRemoteHeaders');
    return [name, {
      url: url(value['url'], 'mcp.url'),
      ...(value['headers'] === undefined ? {} : { headers: stringMap(value['headers'], 'mcp.headers') }),
    }];
  }));
}

function object(value: unknown, where: string, fields?: readonly string[]): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw invalid(`${where} doit être un objet`, 'profile.mustBeObject', { where });
  if (fields && Object.keys(value).some((key) => !fields.includes(key))) throw invalid(`Champ inconnu dans ${where}`, 'profile.unknownField', { where });
  return value as Record<string, unknown>;
}

function optionalText(value: unknown, where: string): string | undefined {
  return value === undefined ? undefined : requiredText(value, where);
}

function requiredText(value: unknown, where: string): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.includes('\0')) throw invalid(`${where} doit être un texte non vide`, 'profile.mustBeText', { where });
  return value;
}

function list(value: unknown, where: string, allowEmptyStrings = false): string[] {
  if (!Array.isArray(value) || !value.every((entry: unknown) => typeof entry === 'string' && !entry.includes('\0') && (allowEmptyStrings || entry.trim().length))) {
    throw invalid(`${where} doit contenir des textes valides`, 'profile.mustBeTextList', { where });
  }
  return value as string[];
}

function stringMap(value: unknown, where: string): Record<string, string> {
  return Object.fromEntries(Object.entries(object(value, where)).map(([key, value]) => {
    if (key.length === 0 || key.includes('\0') || typeof value !== 'string' || value.includes('\0')) throw invalid(`${where} doit associer des noms à des textes`, 'profile.mustBeTextMap', { where });
    return [key, value];
  }));
}

function url(value: unknown, where: string): string {
  const raw = requiredText(value, where);
  let parsed: URL;
  try { parsed = new URL(raw); } catch { throw invalid(`${where} doit être une URL HTTP(S) absolue`, 'profile.urlAbsolute', { where }); }
  if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password || parsed.hash) {
    throw invalid(`${where} doit être une URL HTTP(S), sans identifiants ni fragment`, 'profile.urlNoCredentials', { where });
  }
  return raw;
}

function invalid(message: string, messageKey?: string, params?: MessageParams): WorkflowError {
  return new WorkflowError('INVALID_RUN_OPTIONS', message, {
    ...(messageKey === undefined ? {} : { messageKey }),
    ...(params === undefined ? {} : { params }),
  });
}
