import vm from 'node:vm';
import { ScriptLoadError, type ErrorInfo } from '../errors.js';
import { BOOTSTRAP_SOURCE } from './bootstrap.js';

/** Callback of the script realm, called by the host to settle a hook. */
export type VmCallback = (value: unknown) => void;

/**
 * Host side of the hooks. Every method must return normally: results and
 * failures go through the callbacks, and failures are plain ErrorInfo
 * descriptors, never host Error objects.
 */
export interface SandboxBridge {
  /** `file`, `line` and `column` (both 1-based) locate the caller of agent(), when the engine knows it. */
  agent(
    prompt: unknown, opts: unknown, ok: VmCallback, fail: (error: ErrorInfo) => void,
    file?: unknown, line?: unknown, column?: unknown,
  ): void;
  parallel(thunks: unknown, ok: (list: unknown[]) => void, fail: (error: ErrorInfo) => void): void;
  pipeline(items: unknown, stages: unknown, ok: (list: unknown[]) => void, fail: (error: ErrorInfo) => void): void;
  workflow(nameOrRef: unknown, args: unknown, ok: VmCallback, fail: (error: ErrorInfo) => void): void;
  phase(title: string): void;
  log(message: string): void;
  budgetSpent(): number;
  budgetRemaining(): number;
}

/** Outcome of a script function: its awaited value, or what it threw. */
export interface Settled {
  ok: boolean;
  value: unknown;
}

interface VmApi {
  invoke(fn: unknown, argc: number, a: unknown, b: unknown, c: unknown, done: (ok: boolean, value: unknown) => void): void;
  settle(value: unknown, done: (ok: boolean, value: unknown) => void): void;
}

type Installer = (bridge: SandboxBridge, args: unknown, budgetTotal: number | null) => VmApi;

const bootstrapScript = new vm.Script(BOOTSTRAP_SOURCE, { filename: 'dw:bootstrap' });

/**
 * One script realm (D17: node:vm, for determinism, not as a security
 * boundary). Only JS intrinsics and the workflow globals exist inside.
 */
export class Sandbox {
  private readonly context: vm.Context;
  private readonly api: VmApi;

  constructor(bridge: SandboxBridge, init: { args: unknown; budgetTotal: number | null }) {
    this.context = createBareContext();
    const install = bootstrapScript.runInContext(this.context) as Installer;
    this.api = install(bridge, init.args, init.budgetTotal);
  }

  /**
   * Compiles the script body as the body of an async function, so that
   * top-level await and top-level return work. Returns a function of the
   * script realm.
   */
  compile(body: string, filename: string): unknown {
    const wrapped = `(async function () {"use strict";\n${body}\n})`;
    try {
      return new vm.Script(wrapped, { filename, lineOffset: -1 }).runInContext(this.context);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new ScriptLoadError(filename, [{ code: 'SCRIPT_SYNTAX', message: `syntax error: ${message}` }]);
    }
  }

  /** Calls a script function with no argument and awaits it inside the realm. */
  invoke(fn: unknown): Promise<Settled> {
    return new Promise((resolve) => {
      try {
        this.api.invoke(fn, 0, undefined, undefined, undefined, (ok, value) => resolve({ ok, value }));
      } catch (error) {
        resolve({ ok: false, value: error });
      }
    });
  }

  /** Calls a script function with three arguments (pipeline stages). */
  invoke3(fn: unknown, a: unknown, b: unknown, c: unknown): Promise<Settled> {
    return new Promise((resolve) => {
      try {
        this.api.invoke(fn, 3, a, b, c, (ok, value) => resolve({ ok, value }));
      } catch (error) {
        resolve({ ok: false, value: error });
      }
    });
  }

  /** Awaits a script value inside the realm (a pipeline item may be a promise). */
  settle(value: unknown): Promise<Settled> {
    return new Promise((resolve) => {
      try {
        this.api.settle(value, (ok, settled) => resolve({ ok, value: settled }));
      } catch (error) {
        resolve({ ok: false, value: error });
      }
    });
  }
}

/**
 * A context whose global object belongs to the new realm. With
 * DONT_CONTEXTIFY (Node 22.8 and later) there is no host sandbox object at
 * all; otherwise a null-prototype object keeps `globalThis.constructor` from
 * resolving to the host Object.
 */
function createBareContext(): vm.Context {
  const dontContextify = (vm as unknown as { constants?: { DONT_CONTEXTIFY?: symbol } }).constants?.DONT_CONTEXTIFY;
  if (dontContextify !== undefined) {
    return vm.createContext(dontContextify as unknown as vm.Context);
  }
  return vm.createContext(Object.create(null) as vm.Context);
}
