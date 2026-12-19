import { dirname, resolve } from 'node:path';
import { WorkflowError, errorInfo, isErrorCode, type ErrorInfo, type ScriptIssue } from '../errors.js';
import { currentLocale, localizeDescriptor } from '../i18n.js';
import { loadScript, loadScriptFile, type LoadedScript } from '../script/load.js';
import { toHost } from '../vm/marshal.js';
import { Sandbox, type SandboxBridge } from '../vm/sandbox.js';
import { runAgent } from './agent.js';
import { openStructured, runParallel, runPipeline } from './combinators.js';
import type { RunContext, WorkflowInstance } from './context.js';
import { sha256 } from './hash.js';
import type { Scope } from './scope.js';

/** The script threw (or returned a rejected promise). */
export class ScriptRuntimeError extends WorkflowError {
  /** Stack trace from the script realm, with script line numbers. */
  readonly scriptStack: string | undefined;
  readonly issue: ScriptIssue;

  constructor(workflowName: string, thrown: unknown, script?: Pick<LoadedScript, 'filename' | 'source'>) {
    const info = errorInfo(thrown);
    const origin = info.origin ?? 'script';
    super(isErrorCode(info.code) ? info.code : 'SCRIPT_ERROR',
      `workflow "${workflowName}" failed: ${info.name}: ${info.message}`, {
        name: 'ScriptRuntimeError',
        ...(info.messageKey === undefined ? {} : { messageKey: info.messageKey }),
        ...(info.params === undefined ? {} : { params: info.params }),
        origin,
        locale: info.locale ?? currentLocale(),
      });
    this.scriptStack = readStack(thrown);
    this.issue = {
      ...localizeDescriptor({
        code: this.code,
        message: info.name === 'Error' ? info.message : [info.name, info.message].join(' · '),
        ...(info.messageKey === undefined ? {} : { messageKey: info.messageKey }),
        ...(info.params === undefined ? {} : { params: info.params }),
      }, info.locale ?? currentLocale(), origin),
      ...scriptLocation(this.scriptStack, script),
    };
  }
}

/** Report only frames in the current script. An unrelated VM frame cannot locate a user edit. */
function scriptLocation(stack?: string, script?: Pick<LoadedScript, 'filename' | 'source'>): Pick<ScriptIssue, 'line' | 'column'> {
  if (!stack || !script) return {};
  for (const frame of stack.split('\n').slice(1)) {
    const location = frame.trim();
    if (!location.startsWith('at ')) continue;
    const index = location.lastIndexOf(script.filename + ':');
    if (index < 0) continue;
    const prefix = location.slice(0, index);
    if (prefix !== 'at ' && prefix !== 'at async ' && !prefix.endsWith(' (')) continue;
    const match = /^:(\d+):(\d+)\)?$/u.exec(location.slice(index + script.filename.length));
    if (!match) continue;
    const line = Number(match[1]);
    const column = Number(match[2]) - 1;
    const text = script.source.split(/\r\n|[\r\n\u2028\u2029]/u)[line - 1];
    if (text !== undefined && column >= 0 && column <= text.length) return { line, column };
  }
  return {};
}

/**
 * Runs one script (the root workflow or a child) in its own realm, inside
 * `scope`. Returns its result as host data.
 */
export async function executeWorkflow(
  run: RunContext,
  script: LoadedScript,
  args: unknown,
  scope: Scope,
  isChild: boolean,
): Promise<unknown> {
  const instance: WorkflowInstance = {
    name: script.meta.name,
    rootScope: scope,
    isChild,
    baseDir: script.path ? dirname(script.path) : run.cwd,
  };
  const holder: { sandbox?: Sandbox } = {};
  const bridge = createBridge(run, instance, script, () => {
    if (!holder.sandbox) throw new Error('sandbox not ready');
    return holder.sandbox;
  });
  const sandbox = new Sandbox(bridge, { args, budgetTotal: run.budgetTotal });
  holder.sandbox = sandbox;
  const body = sandbox.compile(script.body, script.filename);
  const settled = await run.scopes.run(scope, () => sandbox.invoke(body));
  if (!settled.ok) throw new ScriptRuntimeError(script.meta.name, settled.value, script);
  return toHost(settled.value);
}

/**
 * Host side of the hooks of one script. Each method reads the current scope
 * synchronously (call order), starts the operation, and settles the script
 * promise through the callbacks. Nothing settles once the run is stopped.
 */
function createBridge(run: RunContext, instance: WorkflowInstance, script: LoadedScript, sandbox: () => Sandbox): SandboxBridge {
  const currentScope = () => run.scopes.current() ?? instance.rootScope;

  const settle = <T>(start: () => Promise<T>, ok: (value: T) => void, fail: (error: ErrorInfo) => void) => {
    if (run.stopped) return;
    let promise: Promise<T>;
    try {
      promise = start();
    } catch (error) {
      promise = Promise.reject(error);
    }
    promise.then(
      (value) => {
        if (run.stopped) return;
        try {
          ok(value);
        } catch (error) {
          safeFail(fail, errorInfo(error));
        }
      },
      (error: unknown) => {
        if (run.stopped) return;
        safeFail(fail, errorInfo(error));
      },
    );
  };

  return {
    agent(prompt, opts, ok, fail, file, line, column) {
      // The static graph only describes the root script.
      const node = !instance.isChild && file === script.filename && typeof column === 'number'
        ? script.agentSites?.get(`${String(line)}:${column - 1}`) : undefined;
      settle(() => runAgent(run, instance, currentScope(), prompt, opts, node), ok, fail);
    },
    parallel(thunks, ok, fail) {
      settle(() => runParallel(run, sandbox(), currentScope(), thunks), ok, fail);
    },
    pipeline(items, stages, ok, fail) {
      settle(() => runPipeline(run, sandbox(), currentScope(), items, stages), ok, fail);
    },
    workflow(nameOrRef, args, ok, fail) {
      settle(() => runChildWorkflow(run, instance, currentScope(), nameOrRef, args), ok, fail);
    },
    phase(title) {
      try {
        if (run.stopped) return;
        instance.currentPhase = title;
        run.events.emit({ type: 'phase', title, workflowPath: instance.rootScope.path });
      } catch {
        // never throw into the script realm
      }
    },
    log(message) {
      try {
        run.log(message, currentScope().path);
      } catch {
        // never throw into the script realm
      }
    },
    budgetSpent() {
      return run.budgetSpent();
    },
    budgetRemaining() {
      return run.budgetRemaining();
    },
  };
}

function safeFail(fail: (error: ErrorInfo) => void, info: ErrorInfo): void {
  try {
    fail(info);
  } catch {
    // the script realm callback itself failed: nothing more to report
  }
}

/**
 * workflow(nameOrRef, args): runs another workflow inline, one level deep.
 * The child shares caps, agent counter, budget, concurrency and signal; it
 * gets its own realm, its own phase state and the scope "wfN".
 */
async function runChildWorkflow(
  run: RunContext,
  parent: WorkflowInstance,
  scope: Scope,
  nameOrRef: unknown,
  rawArgs: unknown,
): Promise<unknown> {
  if (parent.isChild) {
    throw new WorkflowError(
      'WORKFLOW_NESTING',
      'workflow() cannot be called from within a child workflow: nesting is limited to one level. Inline the inner script or call its agents directly.',
    );
  }
  const childScope = scope.child(openStructured(run, scope, 'wf'));
  try {
    const ref = toHost(nameOrRef);
    const args = toHost(rawArgs);
    // Loading reads a file: the journal must not take the pause for the end
    // of the run (D15 quiescence) before the child issues its first calls.
    let running: Promise<unknown>;
    run.enterBusy();
    try {
      const script = await resolveWorkflow(run, parent, ref);
      if (run.stopped) throw new WorkflowError('ABORTED', 'run aborted');
      run.childScripts ??= new Map();
      if (script.path !== undefined) {
        const hash = sha256(script.source);
        run.childScripts.set(JSON.stringify([script.path, hash]), { path: script.path, hash });
      }
      running = executeWorkflow(run, script, args, childScope, true);
    } finally {
      run.leaveBusy();
    }
    const result = await running;
    scope.absorb([childScope]);
    return result;
  } finally {
    scope.inFlight--;
  }
}

async function resolveWorkflow(run: RunContext, parent: WorkflowInstance, ref: unknown): Promise<LoadedScript> {
  const known = run.knownExecutors === undefined ? {} : { knownExecutors: run.knownExecutors };
  if (typeof ref === 'string') {
    const source = Object.prototype.hasOwnProperty.call(run.workflows, ref) ? run.workflows[ref] : undefined;
    if (!source) throw new WorkflowError('WORKFLOW_NOT_FOUND', `unknown workflow "${ref}"`);
    if (typeof source.script === 'string') return loadScript(source.script, { ...known, filename: `workflow:${ref}` });
    if (typeof source.scriptPath === 'string') return loadScriptFile(resolve(run.cwd, source.scriptPath), known);
    throw new WorkflowError('WORKFLOW_NOT_FOUND', `workflow "${ref}" has neither script nor scriptPath`);
  }
  if (ref !== null && typeof ref === 'object' && typeof (ref as { scriptPath?: unknown }).scriptPath === 'string') {
    return loadScriptFile(resolve(parent.baseDir, (ref as { scriptPath: string }).scriptPath), known);
  }
  throw new WorkflowError('INVALID_ARGUMENT', 'workflow() expects a workflow name or { scriptPath }', { kind: 'TypeError' });
}

function readStack(value: unknown): string | undefined {
  try {
    const stack = (value as { stack?: unknown } | null)?.stack;
    return typeof stack === 'string' ? stack : undefined;
  } catch {
    return undefined;
  }
}
