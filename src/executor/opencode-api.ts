/**
 * What the OpenCode adapter uses of an OpenCode server, and how it gets one.
 * Read against @opencode-ai/sdk 1.19.6 (dist/v2/gen/*.d.ts) and checked
 * against the OpenAPI document served by opencode 1.18.31, 2026-12-15.
 *
 * The adapter talks to this interface only, so that tests can replace the
 * server; createSdkApi() implements it with the SDK's v2 client.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import type {
  Agent,
  GlobalEvent,
  Message,
  OpencodeClient,
  OutputFormat,
  Part,
  PermissionRule,
  Provider,
  Session,
  SessionStatus,
} from '@opencode-ai/sdk/v2/client';
import { errorInfo } from '../errors.js';
import { harnessEnvironment } from '../i18n.js';

export interface OpenCodeMessage {
  info: Message;
  parts: Part[];
}

export interface OpenCodePendingRequest {
  id: string;
  sessionID: string;
  kind: 'permission' | 'question';
  v2: boolean;
}

export interface OpenCodeApi {
  createSession(input: { directory: string; title: string; permission: PermissionRule[] }, signal?: AbortSignal): Promise<Session>;
  /** Starts the agent loop and returns at once (204). */
  promptAsync(input: {
    sessionID: string;
    directory: string;
    text: string;
    model?: { providerID: string; modelID: string };
    agent?: string;
    format?: OutputFormat;
    variant?: string;
  }, signal?: AbortSignal): Promise<void>;
  abort(input: { sessionID: string; directory: string }, signal?: AbortSignal): Promise<boolean | void>;
  messages(input: { sessionID: string; directory: string }, signal?: AbortSignal): Promise<OpenCodeMessage[]>;
  /** Newest page first, with a cursor that requests messages preceding that page. */
  messagePage?(input: { sessionID: string; directory: string; before?: string }, signal?: AbortSignal):
    Promise<{ messages: OpenCodeMessage[]; before?: string }>;
  /** One message: unlike messages(), works when the user message carries a json_schema format (opencode 1.18.31). */
  message(input: { sessionID: string; messageID: string; directory: string }, signal?: AbortSignal): Promise<OpenCodeMessage>;
  children(input: { sessionID: string; directory: string }, signal?: AbortSignal): Promise<Session[]>;
  /** Status of the busy sessions of a directory; an idle session may be absent. */
  status(input: { directory: string }, signal?: AbortSignal): Promise<Record<string, SessionStatus>>;
  agents(input: { directory: string }, signal?: AbortSignal): Promise<Agent[]>;
  defaultAgent(input: { directory: string }, signal?: AbortSignal): Promise<string | undefined>;
  mcpNames?(input: { directory: string }, signal?: AbortSignal): Promise<string[]>;
  providers(input: { directory: string }, signal?: AbortSignal): Promise<{ providers: Provider[]; default: Record<string, string> }>;
  pendingRequests?(input: { directory: string; sessionIDs: readonly string[] }, signal?: AbortSignal): Promise<OpenCodePendingRequest[]>;
  /** Refuses a permission request (v1 'permission.asked' or v2 'permission.v2.asked'). */
  rejectPermission(input: { requestID: string; sessionID: string; directory: string; v2: boolean; message: string }, signal?: AbortSignal): Promise<void>;
  rejectQuestion(input: { requestID: string; directory: string; sessionID?: string; v2?: boolean }, signal?: AbortSignal): Promise<void>;
  /** Events of every directory of the server, until the signal aborts. */
  events(signal: AbortSignal): AsyncIterable<GlobalEvent>;
}

export interface OpenCodeConnection {
  api: OpenCodeApi;
  /** Base URL of the server. */
  url: string;
  close(): Promise<void>;
}

function requestOptions(signal: AbortSignal | undefined) {
  return { throwOnError: true, ...(signal === undefined ? {} : { signal }) } as const;
}

export function createSdkApi(client: OpencodeClient): OpenCodeApi {
  // A legacy server may lack some listing routes. A 404 on a per-session
  // route can also mean that this particular session has gone away.
  const unavailable = new Set<string>();
  const list = async <T extends { id: string; sessionID: string }>(
    route: string,
    load: () => Promise<T[]>,
    kind: OpenCodePendingRequest['kind'],
    v2: boolean,
  ): Promise<OpenCodePendingRequest[]> => {
    if (unavailable.has(route)) return [];
    try {
      const entries = await load();
      return entries.map(({ id, sessionID }) => ({ id, sessionID, kind, v2 }));
    } catch (error) {
      const status = openCodeHttpStatus(error);
      if (status === 404 || status === 405) {
        if (status === 405 || !v2) unavailable.add(route);
        return [];
      }
      throw error;
    }
  };
  return {
    async createSession({ directory, title, permission }, signal) {
      return (await client.session.create({ directory, title, permission }, requestOptions(signal))).data;
    },
    async promptAsync({ sessionID, directory, text, model, agent, format, variant }, signal) {
      await client.session.promptAsync(
        {
          sessionID,
          directory,
          parts: [{ type: 'text', text }],
          ...(model === undefined ? {} : { model }),
          ...(agent === undefined ? {} : { agent }),
          ...(format === undefined ? {} : { format }),
          ...(variant === undefined ? {} : { variant }),
        },
        requestOptions(signal),
      );
    },
    async abort({ sessionID, directory }, signal) {
      return (await client.session.abort({ sessionID, directory }, requestOptions(signal))).data;
    },
    async messages({ sessionID, directory }, signal) {
      return (await client.session.messages({ sessionID, directory }, requestOptions(signal))).data;
    },
    async messagePage({ sessionID, directory, before }, signal) {
      const page = await client.session.messages({ sessionID, directory, limit: 1, ...(before === undefined ? {} : { before }) }, requestOptions(signal));
      const cursor = page.response.headers.get('X-Next-Cursor');
      return { messages: page.data, ...(cursor ? { before: cursor } : {}) };
    },
    async message({ sessionID, messageID, directory }, signal) {
      return (await client.session.message({ sessionID, messageID, directory }, requestOptions(signal))).data;
    },
    async children({ sessionID, directory }, signal) {
      return (await client.session.children({ sessionID, directory }, requestOptions(signal))).data;
    },
    async status({ directory }, signal) {
      return (await client.session.status({ directory }, requestOptions(signal))).data;
    },
    async agents({ directory }, signal) {
      return (await client.app.agents({ directory }, requestOptions(signal))).data;
    },
    async defaultAgent({ directory }, signal) {
      return (await client.config.get({ directory }, requestOptions(signal))).data.default_agent;
    },
    async mcpNames({ directory }, signal) {
      return Object.keys((await client.config.get({ directory }, requestOptions(signal))).data.mcp ?? {});
    },
    async providers({ directory }, signal) {
      return (await client.config.providers({ directory }, requestOptions(signal))).data;
    },
    async pendingRequests({ directory, sessionIDs }, signal) {
      const options = requestOptions(signal);
      const owned = new Set(sessionIDs);
      const pending = await Promise.allSettled([
        list('v1-permission', async () => (await client.permission.list({ directory }, options)).data, 'permission', false),
        list('v1-question', async () => (await client.question.list({ directory }, options)).data, 'question', false),
        ...sessionIDs.flatMap((sessionID) => [
          list('v2-permission', async () => (await client.v2.session.permission.list({ sessionID }, options)).data.data, 'permission', true),
          list('v2-question', async () => (await client.v2.session.question.list({ sessionID }, options)).data.data, 'question', true),
        ]),
      ]);
      return pending.flatMap((entry) => entry.status === 'fulfilled' ? entry.value.filter((item) => owned.has(item.sessionID)) : []);
    },
    async rejectPermission({ requestID, sessionID, directory, v2, message }, signal) {
      const options = requestOptions(signal);
      if (v2) await client.v2.session.permission.reply({ sessionID, requestID, reply: 'reject', message }, options);
      else if ((await client.permission.reply({ requestID, directory, reply: 'reject', message }, options)).data === false) {
        throw new Error('OpenCode did not refuse the permission request');
      }
    },
    async rejectQuestion({ requestID, directory, sessionID, v2 }, signal) {
      const options = requestOptions(signal);
      if (v2 && sessionID !== undefined) await client.v2.session.question.reject({ sessionID, requestID }, options);
      else if ((await client.question.reject({ requestID, directory }, options)).data === false) {
        throw new Error('OpenCode did not refuse the question');
      }
    },
    async *events(signal) {
      const { stream } = await client.global.event({ signal, sseMaxRetryAttempts: 1 });
      yield* stream;
    },
  };
}

export function openCodeHttpStatus(error: unknown): number | undefined {
  const status = (error as { cause?: { status?: unknown } } | null)?.cause?.status;
  return typeof status === 'number' ? status : undefined;
}

export interface ConnectOptions {
  /** Use this running server instead of starting one. */
  baseUrl?: string;
  /** Basic auth of `baseUrl` (OPENCODE_SERVER_PASSWORD of that server). */
  password?: string;
  username?: string;
  /** Binary started by `opencode serve`. Default 'opencode', from PATH. */
  command?: string;
  /** Environment of the started server, laid over the runtime's own (undefined removes). */
  env?: Record<string, string | undefined>;
  /** OpenCode configuration layered over the user's (OPENCODE_CONFIG_CONTENT). */
  config?: Record<string, unknown>;
  /** How long to wait for the server to listen. Default 20 s. */
  startTimeoutMs?: number;
}

/**
 * Connects to OpenCode: to `baseUrl`, or to a server started for this
 * executor on a free loopback port, protected by a random password
 * (OPENCODE_SERVER_PASSWORD, HTTP basic auth). The started server inherits
 * the runtime's environment, so provider variables pass through.
 */
export async function connectOpenCode(options: ConnectOptions = {}): Promise<OpenCodeConnection> {
  const sdk = await import('@opencode-ai/sdk/v2/client');
  if (options.baseUrl !== undefined) {
    const auth = options.password === undefined ? {} : { authorization: basicAuth(options.username ?? 'opencode', options.password) };
    const client = sdk.createOpencodeClient({ baseUrl: options.baseUrl, headers: auth });
    return { api: createSdkApi(client), url: options.baseUrl, close: async () => undefined };
  }

  const password = randomBytes(24).toString('base64url');
  const env: Record<string, string | undefined> = { ...process.env };
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  env['OPENCODE_SERVER_PASSWORD'] = password;
  if (options.config !== undefined) env['OPENCODE_CONFIG_CONTENT'] = JSON.stringify(options.config);
  const username = env['OPENCODE_SERVER_USERNAME'] || 'opencode';

  const server = await startServer(options.command ?? 'opencode', harnessEnvironment(env), options.startTimeoutMs ?? 20_000);
  // A host that exits without close() must not leave the server running.
  const killOnExit = () => {
    server.process.kill('SIGTERM');
  };
  process.once('exit', killOnExit);
  const client = sdk.createOpencodeClient({ baseUrl: server.url, headers: { authorization: basicAuth(username, password) } });
  return {
    api: createSdkApi(client),
    url: server.url,
    close: async () => {
      process.removeListener('exit', killOnExit);
      await stopProcess(server.process);
    },
  };
}

function basicAuth(username: string, password: string): string {
  return `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
}

/** `opencode serve` prints "opencode server listening on <url>" once it accepts requests. */
async function startServer(command: string, env: Record<string, string | undefined>, timeoutMs: number): Promise<{ url: string; process: ChildProcess }> {
  const child = spawn(command, ['serve', '--hostname=127.0.0.1', '--port=0'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  const keep = (chunk: Buffer) => {
    output = (output + chunk.toString()).slice(-8000);
  };
  child.stderr?.on('data', keep);
  try {
    const url = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`opencode serve did not listen within ${timeoutMs} ms${tail(output)}`)), timeoutMs);
      let pending = '';
      child.stdout?.on('data', (chunk: Buffer) => {
        keep(chunk);
        pending += chunk.toString();
        const match = /opencode server listening on (https?:\/\/\S+)/.exec(pending);
        if (match?.[1] !== undefined) {
          clearTimeout(timer);
          resolve(match[1]);
        }
        pending = pending.slice(-1000);
      });
      child.once('error', (error) => {
        clearTimeout(timer);
        reject(new Error(`cannot start ${command}: ${errorInfo(error).message}`));
      });
      child.once('exit', (code, signal) => {
        clearTimeout(timer);
        reject(new Error(`opencode serve exited (${signal ?? `code ${code}`})${tail(output)}`));
      });
    });
    return { url, process: child };
  } catch (error) {
    await stopProcess(child);
    throw error;
  }
}

function tail(output: string): string {
  const text = output.trim();
  return text === '' ? '' : `: ${text.slice(-1000)}`;
}

/** SIGTERM, then SIGKILL after a grace period. */
function stopProcess(child: ChildProcess, graceMs = 3000): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
    }, graceMs);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    if (!child.kill('SIGTERM')) {
      clearTimeout(timer);
      resolve();
    }
  });
}
