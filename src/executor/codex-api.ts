/// <reference lib="es2024.promise" />

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { addAbortListener } from 'node:events';
import { createInterface, type Interface } from 'node:readline';

export type RpcObject = Record<string, unknown>;

export function rpcObject(value: unknown): RpcObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RpcObject : {};
}

export class CodexRpcError extends Error {
  constructor(readonly body: RpcObject) {
    super(typeof body['message'] === 'string' ? body['message'] : 'Codex rejected the request');
  }
}

/** A private stdio connection to Codex App Server. Only the owner starts turns. */
export class CodexAppServer {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly lines: Interface;
  private readonly pending = new Map<number, PromiseWithResolvers<RpcObject>>();
  private readonly closed = Promise.withResolvers<void>();
  private readonly disconnected = Promise.withResolvers<never>();
  private failure?: Error;
  private nextId = 0;

  readonly disconnect = this.disconnected.promise;

  constructor(
    executable: string,
    cwd: string,
    env: NodeJS.ProcessEnv,
    disableDelegation: boolean,
    onNotification: (method: string, params: RpcObject) => void,
    configuration: readonly string[] = [],
  ) {
    const args = ['app-server', '--listen', 'stdio://'];
    if (disableDelegation) args.push('--disable', 'multi_agent');
    for (const override of configuration) args.push('-c', override);
    this.child = spawn(executable, args, { cwd, env, stdio: 'pipe', windowsHide: true });
    this.lines = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    // Child stderr can include prompts, credentials or arbitrary tool output.
    this.child.stderr.resume();
    this.child.on('error', (error) => this.fail(error));
    this.child.stdin.on('error', (error) => this.fail(error));
    this.lines.on('error', (error) => this.fail(error));
    this.lines.once('close', () => this.fail(new Error('Codex App Server closed its output stream')));
    this.child.once('close', (code, signal) => {
      this.fail(new Error(`Codex App Server closed (${signal ?? `exit ${code ?? 'unknown'}`})`));
      this.closed.resolve();
    });
    void this.disconnect.catch(() => undefined);
    this.lines.on('line', (line) => {
      try {
        this.receive(rpcObject(JSON.parse(line)), onNotification);
      } catch (error) {
        this.fail(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  request(method: string, params: RpcObject): Promise<RpcObject> {
    if (this.failure) return Promise.reject(this.failure);
    const id = this.nextId++;
    const reply = Promise.withResolvers<RpcObject>();
    this.pending.set(id, reply);
    this.send({ method, id, params });
    return reply.promise;
  }

  initialized(): void {
    this.send({ method: 'initialized' });
  }

  async close(): Promise<void> {
    this.child.stdin.end();
    try {
      await waitForCodex(this.closed.promise, AbortSignal.timeout(750));
      return;
    } catch {
      this.child.kill('SIGTERM');
    }
    try {
      await waitForCodex(this.closed.promise, AbortSignal.timeout(750));
    } catch {
      this.child.kill('SIGKILL');
      await waitForCodex(this.closed.promise, AbortSignal.timeout(750)).catch(() => {
        this.lines.close();
        this.child.stdout.destroy();
        this.child.stderr.destroy();
        this.child.unref();
        this.fail(new Error('Codex App Server did not close'));
      });
    }
  }

  private send(message: RpcObject): void {
    if (!this.failure) this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private receive(message: RpcObject, notify: (method: string, params: RpcObject) => void): void {
    const { id, method, params, error, result } = message;
    if (typeof method === 'string') {
      if (typeof id === 'string' || typeof id === 'number') {
        const reply = unattendedResponse(method);
        this.send({ id, ...reply });
      } else {
        notify(method, rpcObject(params));
      }
    } else if (typeof id === 'number') {
      const reply = this.pending.get(id);
      this.pending.delete(id);
      if (error !== undefined) reply?.reject(new CodexRpcError(rpcObject(error)));
      else reply?.resolve(rpcObject(result));
    }
  }

  private fail(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    this.disconnected.reject(error);
    for (const reply of this.pending.values()) reply.reject(error);
    this.pending.clear();
  }
}

function unattendedResponse(method: string): RpcObject {
  switch (method) {
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval':
      return { result: { decision: 'decline' } };
    case 'item/permissions/requestApproval':
      return { result: { permissions: {}, scope: 'turn' } };
    case 'mcpServer/elicitation/request':
      return { result: { action: 'decline', content: null } };
    default:
      return { error: { code: -32601, message: `Workflow runtime cannot handle server request ${method}` } };
  }
}

export async function waitForCodex<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  const aborted = Promise.withResolvers<never>();
  const listener = addAbortListener(signal, () => aborted.reject(signal.reason));
  try {
    return await Promise.race([work, aborted.promise]);
  } finally {
    listener[Symbol.dispose]();
  }
}
