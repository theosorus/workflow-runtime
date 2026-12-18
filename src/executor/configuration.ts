import { randomBytes } from 'node:crypto';
import { WorkflowError, errorInfo } from '../errors.js';
import { ClaudeCodeExecutor, type ClaudeCodeExecutorOptions } from './claude-code.js';
import { CodexExecutor } from './codex.js';
import { FakeExecutor } from './fake.js';
import { OpenCodeExecutor } from './opencode.js';
import { openCodeProfile } from './opencode-profile.js';
import { applyProfile, type HarnessConfiguration, type HarnessProfile, type ProfileProvider } from './profile.js';
import type { AgentActivity, AgentRequest, AgentResult, Executor, ExecutorContext } from './types.js';

export { HARNESS_CONFIG_ENV, readHarnessConfiguration, type HarnessConfiguration } from './profile.js';

export const BUILTIN_EXECUTOR_IDS = ['fake', 'claude-code', 'codex', 'opencode'] as const;

/**
 * `builder`: the authoring agent, without plugins, hooks, MCP or session.
 * `readTools`: what it may use on the project folder, read-only. Without a
 * folder it has no tool at all.
 */
export function createBuiltinExecutor(id: string, configuration?: HarnessConfiguration,
  options?: { builder?: boolean; readTools?: readonly string[] }): Executor {
  if (id === 'fake') return new FakeExecutor();
  if (id !== 'claude-code' && id !== 'codex' && id !== 'opencode') {
    throw new WorkflowError('UNKNOWN_EXECUTOR', 'Harnais inconnu');
  }
  const builder = options?.builder === true;
  const configured = configuration?.executors[id];
  const profile: HarnessProfile | undefined = builder
    ? {
      ...(configured?.provider === undefined ? {} : { provider: configured.provider }),
      permissions: { mode: 'read-only', tools: { allow: [...(options?.readTools ?? [])] } },
      mcpServers: {},
    }
    : configured;
  const provider = profile?.provider;
  // A custom local model may not implement tool calling, which OpenCode uses
  // for its native StructuredOutput path. The builder can validate JSON text.
  const textBuilder = builder && id === 'opencode' && provider?.baseURL !== undefined;
  const nonce = id === 'opencode' ? randomBytes(6).toString('hex') : '';
  // OpenCode merges provider and MCP tables by ID. Fresh IDs prevent a new
  // transport from inheriting a native endpoint's headers or API credentials.
  const alias = id === 'opencode' && provider?.baseURL !== undefined && provider.id !== undefined
    ? { original: provider.id, internal: `${provider.id}-dw-${nonce}` }
    : undefined;
  const openCodeProvider = alias === undefined ? provider : { ...provider, id: alias.internal };
  const base = id === 'claude-code' ? new ClaudeCodeExecutor(claudeProfile(provider, builder, (options?.readTools?.length ?? 0) > 0))
    : id === 'codex' ? new CodexExecutor({ ...(provider === undefined ? {} : { provider }), builder })
      : new OpenCodeExecutor(openCodeProfile(openCodeProvider, undefined, builder));

  const openCodeBySelection = new Map<string, OpenCodeExecutor>();
  const redact = redactor(profile);
  return {
    id: base.id,
    protocolVersion: base.protocolVersion,
    capabilities: textBuilder ? { ...base.capabilities, structuredOutput: 'none' } : base.capabilities,
    prepare: (input, selection) => applyProfile(input, selection, profile, configuration?.revision),
    plan: (input) => base.plan(input),
    ...(base instanceof ClaudeCodeExecutor ? { matchesModel: (allowed, observed) => base.matchesModel(allowed, observed) } : {}),
    run: async (request, context) => {
      let executor = base;
      let effective = request;
      if (id === 'opencode' && request.mcpServers !== undefined) {
        // OpenCode configures MCP at the server level. Reuse a server only
        // for calls that share a selection, regardless of parallelism.
        const names = Object.keys(request.mcpServers).sort();
        const key = JSON.stringify(names);
        const aliases = new Map([...names].sort((a, b) => b.length - a.length).map((name) => [name, `${name}-dw-${nonce}`]));
        const servers = Object.fromEntries(Object.entries(request.mcpServers).map(([name, transport]) => [aliases.get(name)!, transport]));
        const rewrite = (name: string) => {
          for (const [original, renamed] of aliases) {
            if (name.startsWith(original + '_')) return renamed + name.slice(original.length);
          }
          return name;
        };
        const tools = request.permissions.tools;
        effective = {
          ...request, mcpServers: servers,
          ...(tools === undefined ? {} : { permissions: { mode: request.permissions.mode, tools: {
            ...(tools.allow === undefined ? {} : { allow: tools.allow.map(rewrite) }),
            ...(tools.deny === undefined ? {} : { deny: tools.deny.map(rewrite) }),
          } } }),
        };
        let isolated = openCodeBySelection.get(key);
        if (!isolated) {
          isolated = new OpenCodeExecutor(openCodeProfile(openCodeProvider, servers, builder));
          openCodeBySelection.set(key, isolated);
        }
        executor = isolated;
      }
      if (alias !== undefined) {
        const model = effective.model === undefined ? undefined : renameProvider(effective.model, alias.original, alias.internal);
        effective = {
          ...effective,
          ...(model === undefined ? {} : { model }),
          ...(effective.allowedModels === undefined ? {} : {
            allowedModels: effective.allowedModels.map((name) => renameProvider(name, alias.original, alias.internal)),
          }),
        };
      }
      if (textBuilder) {
        const { schema: _nativeSchema, ...textRequest } = effective;
        effective = textRequest;
      }
      const result = redact === undefined ? await executor.run(effective, context) : await runProfiled(executor, effective, context, redact);
      return alias === undefined ? result : {
        ...result,
        ...(result.model === undefined ? {} : { model: renameProvider(result.model, alias.internal, alias.original) }),
        ...(result.observedModels === undefined ? {} : {
          observedModels: result.observedModels.map((name) => renameProvider(name, alias.internal, alias.original)),
        }),
      };
    },
    close: async () => {
      await Promise.all([...(base instanceof OpenCodeExecutor ? [base] : []), ...openCodeBySelection.values()]
        .map((executor) => executor.close()));
    },
  };
}

function renameProvider(model: string, from: string, to: string): string {
  return model.startsWith(from + '/') ? to + model.slice(from.length) : model;
}

function claudeProfile(provider: ProfileProvider | undefined, builder: boolean, exploring = false): ClaudeCodeExecutorOptions {
  const env: NodeJS.ProcessEnv = {};
  if (provider?.baseURL !== undefined) {
    env['ANTHROPIC_BASE_URL'] = provider.baseURL;
    // A keyless gateway gets a neutral key instead of falling back to OAuth.
    env['ANTHROPIC_API_KEY'] = 'dw-local';
    env['ANTHROPIC_AUTH_TOKEN'] = undefined;
    env['ANTHROPIC_CUSTOM_HEADERS'] = undefined;
    env['CLAUDE_CODE_USE_BEDROCK'] = undefined;
    env['CLAUDE_CODE_USE_VERTEX'] = undefined;
    env['CLAUDE_CODE_USE_FOUNDRY'] = undefined;
  }
  if (provider?.apiKey !== undefined) {
    const bearer = provider.apiKeyMode === 'bearer';
    env['ANTHROPIC_API_KEY'] = bearer ? undefined : provider.apiKey;
    env['ANTHROPIC_AUTH_TOKEN'] = bearer ? provider.apiKey : undefined;
  }
  return {
    ...(Object.keys(env).length === 0 ? {} : { env }),
    // Each search is a turn: exploring the structure needs a little room.
    ...(builder ? { settingSources: [], persistSession: false, disableAllHooks: true, maxTurns: exploring ? 16 : 4 } : {}),
  };
}

function redactor(profile: HarnessProfile | undefined): ((text: string) => string) | undefined {
  const secrets = new Set([
    profile?.provider?.apiKey,
    ...Object.values(profile?.mcpServers ?? {}).flatMap((server) => Object.values('command' in server
      ? server.env ?? {} : server.headers ?? {})),
  ].filter((value): value is string => value !== undefined && value.length > 0));
  if (secrets.size === 0) return undefined;
  // Replace full values before a shorter overlapping secret can alter them.
  const ordered = [...secrets].sort((a, b) => b.length - a.length);
  return (text) => {
    for (const secret of ordered) text = text.replaceAll(secret, '[masqué]');
    return text;
  };
}

function redactActivity(activity: AgentActivity, redact: (text: string) => string): AgentActivity {
  switch (activity.kind) {
    case 'text': return { ...activity, text: redact(activity.text) };
    case 'notice': return { ...activity, message: redact(activity.message) };
    case 'tool-call': return { ...activity, input: redactValue(activity.input, redact) };
    case 'tool-result': return activity.output === undefined ? activity : { ...activity, output: redact(activity.output) };
  }
}

function redactValue(value: unknown, redact: (text: string) => string): unknown {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map((entry) => redactValue(entry, redact));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [redact(key), redactValue(entry, redact)]));
}

async function runProfiled(
  executor: Executor,
  request: AgentRequest,
  context: ExecutorContext,
  redact: (text: string) => string,
): Promise<AgentResult> {
  let result: AgentResult;
  try {
    result = await executor.run(request, {
      ...context,
      onActivity(activity) { context.onActivity(redactActivity(activity, redact)); },
    });
  } catch (error) {
    return { status: 'error', error: { message: redact(errorInfo(error).message), code: 'EXECUTOR_EXCEPTION' } };
  }
  return {
    ...result,
    ...(result.text === undefined ? {} : { text: redact(result.text) }),
    ...(result.structured === undefined ? {} : { structured: redactValue(result.structured, redact) }),
    ...(result.error === undefined ? {} : { error: { ...result.error, message: redact(result.error.message) } }),
  };
}
