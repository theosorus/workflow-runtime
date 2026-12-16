import type { ConnectOptions } from './opencode-api.js';
import type { ProfileMcpServer, ProfileProvider } from './profile.js';

const PROVIDER_PACKAGES = {
  'openai-compatible': '@ai-sdk/openai-compatible',
  openai: '@ai-sdk/openai',
  anthropic: '@ai-sdk/anthropic',
} as const;

/** The OpenCode 1.x config shape consumed by the runtime's existing v2 client. */
export function openCodeProfile(
  provider: ProfileProvider | undefined,
  servers: Record<string, ProfileMcpServer> | undefined,
  builder: boolean,
): ConnectOptions {
  const env: NodeJS.ProcessEnv = {};
  const config: Record<string, unknown> = {};
  if (provider?.id !== undefined) {
    const options: Record<string, string> = {};
    if (provider.baseURL !== undefined) options['baseURL'] = provider.baseURL;
    if (provider.apiKey !== undefined) {
      env['DW_OPENCODE_PROVIDER_KEY'] = provider.apiKey;
      options['apiKey'] = '{env:DW_OPENCODE_PROVIDER_KEY}';
    }
    const adapter = provider.adapter ?? (provider.baseURL === undefined ? undefined : 'openai-compatible');
    config['provider'] = { [provider.id]: {
      ...(provider.name === undefined ? {} : { name: provider.name }),
      ...(adapter === undefined ? {} : { npm: PROVIDER_PACKAGES[adapter] }),
      ...(Object.keys(options).length === 0 ? {} : { options }),
      ...(provider.models === undefined ? {} : {
        models: Object.fromEntries(provider.models.map((model) => [model, { name: model }])),
      }),
    } };
  }
  if (servers !== undefined) {
    config['mcp'] = Object.fromEntries(Object.entries(servers).map(([name, server], index) => [
      name, 'command' in server
        ? { type: 'local', enabled: true, command: [server.command, ...(server.args ?? [])], environment: fromEnvironment(server.env, env, index) }
        : { type: 'remote', enabled: true, url: server.url, headers: fromEnvironment(server.headers, env, index),
          ...(Object.keys(server.headers ?? {}).some((key) => key.toLowerCase() === 'authorization') ? { oauth: false } : {}) },
    ]));
  }
  if (builder) {
    // Allow the user's authenticated providers, but don't load workspace plugins
    // or automatically share a conversational drafting session.
    env['OPENCODE_DISABLE_PROJECT_CONFIG'] = 'true';
    config['share'] = 'disabled';
    config['autoshare'] = false;
  }
  return {
    ...(Object.keys(config).length === 0 ? {} : { config }),
    ...(Object.keys(env).length === 0 ? {} : { env }),
  };
}

function fromEnvironment(values: Record<string, string> | undefined, env: NodeJS.ProcessEnv, index: number): Record<string, string> {
  return Object.fromEntries(Object.entries(values ?? {}).map(([name, value], sequence) => {
    const key = `DW_OPENCODE_MCP_${index}_${sequence}`;
    env[key] = value;
    return [name, `{env:${key}}`];
  }));
}
