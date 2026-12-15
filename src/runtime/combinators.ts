import { WorkflowError, errorInfo } from '../errors.js';
import type { Sandbox, Settled } from '../vm/sandbox.js';
import { MAX_ITEMS_PER_CALL, type RunContext } from './context.js';
import type { Scope } from './scope.js';

const BUDGET_ERROR_NAME = 'WorkflowBudgetExceededError';

/**
 * parallel(thunks): a barrier. Every thunk runs in its own scope
 * ("par0[i]"); a thunk that throws becomes null at its position, with a log
 * line, and the call itself never rejects for one element.
 *
 * Order of checks: array, item cap, empty, agent cap,
 * function type. Everything before the first await runs synchronously, so
 * scope ids follow call order.
 */
export async function runParallel(run: RunContext, sandbox: Sandbox, scope: Scope, thunks: unknown): Promise<unknown[]> {
  if (!Array.isArray(thunks)) {
    throw new WorkflowError('INVALID_ARGUMENT', 'parallel() expects an array of functions', { kind: 'TypeError' });
  }
  const list = snapshot(thunks);
  if (list.length === 0) return [];
  run.checkAgentCap();
  for (const thunk of list) {
    if (typeof thunk !== 'function') {
      throw new WorkflowError('INVALID_ARGUMENT', 'parallel() expects an array of functions, not promises. Wrap each call: () => agent(...)', {
        kind: 'TypeError',
      });
    }
  }
  const id = openStructured(run, scope, 'par');
  const branches = list.map((_, i) => scope.child(`${id}[${i}]`));
  let settled: Settled[];
  try {
    settled = await Promise.all(list.map((thunk, i) => run.scopes.run(branches[i] as Scope, () => sandbox.invoke(thunk))));
  } finally {
    scope.inFlight--;
  }
  scope.absorb(branches);
  return collect(run, scope, 'parallel', settled);
}

/**
 * pipeline(items, ...stages): each item runs through every stage on its
 * own, with no barrier between stages. A stage gets (prev, item, index);
 * prev is the item for the first stage. A stage that throws makes the item
 * null with a log line; a stage that returns null stops the item silently.
 * The result has the length and order of `items`.
 */
export async function runPipeline(run: RunContext, sandbox: Sandbox, scope: Scope, items: unknown, stages: unknown): Promise<unknown[]> {
  if (!Array.isArray(items)) {
    throw new WorkflowError('INVALID_ARGUMENT', 'pipeline() expects an array as the first argument', { kind: 'TypeError' });
  }
  const list = snapshot(items);
  const stageList = snapshot(stages);
  if (list.length === 0) return [];
  run.checkAgentCap();
  for (const stage of stageList) {
    if (typeof stage !== 'function') {
      throw new WorkflowError('INVALID_ARGUMENT', 'pipeline() stages must be functions: pipeline(items, item => ..., result => ...)', {
        kind: 'TypeError',
      });
    }
  }
  const id = openStructured(run, scope, 'pipe');
  const itemScopes = list.map((_, i) => scope.child(`${id}[${i}]`));
  let settled: Settled[];
  try {
    settled = await Promise.all(
      list.map(async (item, i): Promise<Settled> => {
        const itemScope = itemScopes[i] as Scope;
        let current = await sandbox.settle(item);
        for (let s = 0; s < stageList.length && current.ok; s++) {
          if (current.value === null) break;
          const prev = current.value;
          current = await run.scopes.run(itemScope.extend(`.s${s}`), () => sandbox.invoke3(stageList[s], prev, item, i));
        }
        return current;
      }),
    );
  } finally {
    scope.inFlight--;
  }
  scope.absorb(itemScopes);
  return collect(run, scope, 'pipeline', settled);
}

/**
 * Allocates the id of a parallel(), pipeline() or workflow() call and
 * counts it in flight in the calling scope until it settles (the caller
 * decrements). The racy rule applies to it as to an agent call: ids
 * allocated in an order that depends on timing make every slot below
 * them unreliable for D15.
 */
export function openStructured(run: RunContext, scope: Scope, kind: 'par' | 'pipe' | 'wf'): string {
  const id = scope.nextId(kind);
  if (scope.noteIssue(run.epoch)) run.markRacy(scope.path);
  scope.inFlight++;
  return id;
}

function collect(run: RunContext, scope: Scope, name: 'parallel' | 'pipeline', settled: Settled[]): unknown[] {
  let dropped = 0;
  const out = settled.map((entry, i) => {
    if (entry.ok) return entry.value;
    const info = errorInfo(entry.value);
    run.issues.push({ combinator: name, index: i, path: scope.path, error: info });
    if (info.name === BUDGET_ERROR_NAME) {
      dropped++;
      return null;
    }
    run.log(`${name}[${i}] failed: ${info.message}`, scope.path);
    return null;
  });
  if (dropped > 0) {
    const unit = name === 'parallel' ? (dropped === 1 ? 'slot' : 'slots') : dropped === 1 ? 'item' : 'items';
    run.log(`${name}: ${dropped} ${unit} dropped, token budget exceeded`, scope.path);
  }
  return out;
}

/**
 * Copies an array of the script realm. More than MAX_ITEMS_PER_CALL
 * elements is an error, never a truncation. An element that cannot be read
 * becomes undefined.
 */
function snapshot(value: unknown): unknown[] {
  const array = value as ArrayLike<unknown>;
  const length = array.length;
  if (length > MAX_ITEMS_PER_CALL) {
    throw new WorkflowError('ITEM_CAP', `array length ${length} exceeds the maximum of ${MAX_ITEMS_PER_CALL} items per parallel() or pipeline() call`, {
      kind: 'RangeError',
    });
  }
  const out: unknown[] = [];
  for (let i = 0; i < length; i++) {
    try {
      out.push(array[i]);
    } catch {
      out.push(undefined);
    }
  }
  return out;
}
