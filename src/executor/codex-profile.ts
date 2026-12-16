import { randomBytes } from 'node:crypto';
import type { ProfileMcpServer, ProfileProvider } from './profile.js';

const CREDENTIAL = 'DW_CODEX_PROVIDER_KEY';
const MCP_ENV_PREFIX = 'DW_CODEX_MCP_';

type TomlValue = string | boolean | TomlValue[] | { [key: string]: TomlValue };

/**
 * The CLI's -c options are visible in process listings. Forward provider and
 * remote MCP credentials through named environment variables. For stdio
 * servers use a relay so that two servers can receive different values for
 * the same name, without changing Codex's own environment.
 */
export function codexProfile(
  provider: ProfileProvider | undefined,
  servers: Record<string, ProfileMcpServer> | undefined,
  builder: boolean,
  disabledServers: readonly string[] = [],
): { env: NodeJS.ProcessEnv; overrides: string[] } {
  const env: NodeJS.ProcessEnv = {};
  const overrides: string[] = [];
  if (provider?.baseURL !== undefined || provider?.apiKey !== undefined) {
    const modelProvider: { [key: string]: TomlValue } = {
      name: provider.name ?? provider.id ?? 'Dynamic Workflow',
      base_url: provider.baseURL ?? 'https://api.openai.com/v1',
      wire_api: 'responses',
      requires_openai_auth: false,
      supports_websockets: false,
    };
    if (provider.apiKey !== undefined) {
      env[CREDENTIAL] = provider.apiKey;
      modelProvider['env_key'] = CREDENTIAL;
    }
    const id = `dw_${randomBytes(6).toString('hex')}`;
    overrides.push(`model_provider=${toml(id)}`, `model_providers.${id}=${toml(modelProvider)}`);
  } else if (provider?.id !== undefined) {
    overrides.push(`model_provider=${toml(provider.id)}`);
  }
  if (servers !== undefined) {
    const config = Object.fromEntries([
      ...disabledServers.map((name) => [name, { enabled: false }]),
      ...Object.entries(servers).map(([name, server], index) => [
        name, 'command' in server ? codexStdio(server, index, env) : codexHttp(server, index, env),
      ]),
    ]) as Record<string, TomlValue>;
    overrides.push(`mcp_servers=${toml(config)}`);
  }
  for (const key of Object.keys(env)) overrides.push(`shell_environment_policy.set.${key}=""`);
  if (builder) {
    overrides.push('features.hooks=false', 'features.shell_tool=false',
      'features.multi_agent_v2=false', 'features.apps=false', 'web_search="disabled"');
  }
  return { env, overrides };
}

function codexStdio(
  server: Extract<ProfileMcpServer, { command: string }>,
  index: number,
  env: NodeJS.ProcessEnv,
): TomlValue {
  const args = server.args ?? [];
  if (server.env === undefined || Object.keys(server.env).length === 0) return { command: server.command, args, enabled: true };
  const keys = Object.fromEntries(Object.entries(server.env).map(([name, value], sequence) => {
    const key = `${MCP_ENV_PREFIX}${index}_${sequence}`;
    env[key] = value;
    return [name, key];
  }));
  return {
    command: process.execPath,
    args: ['-e', STDIO_RELAY, '--', JSON.stringify(keys), server.command, ...args],
    env_vars: Object.values(keys),
    enabled: true,
  };
}

function codexHttp(
  server: Extract<ProfileMcpServer, { url: string }>,
  index: number,
  env: NodeJS.ProcessEnv,
): TomlValue {
  const env_http_headers = Object.fromEntries(Object.entries(server.headers ?? {}).map(([name, value], sequence) => {
    const key = `${MCP_ENV_PREFIX}${index}_${sequence}`;
    env[key] = value;
    return [name, key];
  }));
  return { url: server.url, env_http_headers, enabled: true };
}

function toml(value: TomlValue): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return `[${value.map(toml).join(', ')}]`;
  return `{ ${Object.entries(value).map(([key, item]) => `${toml(key)} = ${toml(item)}`).join(', ')} }`;
}

const STDIO_RELAY = `
const [mapping, command, ...args] = process.argv.slice(1);
const env = { ...process.env };
const values = Object.entries(JSON.parse(mapping)).map(([name, key]) => [name, env[key]]);
for (const name of Object.keys(env)) {
  if (name.startsWith('${MCP_ENV_PREFIX}') || name === '${CREDENTIAL}') delete env[name];
}
const child = require('node:child_process').spawn(command, args, {
  env: { ...env, ...Object.fromEntries(values) }, stdio: 'inherit'
});
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => child.kill(signal));
child.once('error', () => { process.exitCode = 1; });
child.once('exit', (code) => { process.exitCode = code ?? 1; });
`;
