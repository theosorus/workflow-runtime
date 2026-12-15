import { WorkflowError } from '../errors.js';
import type { Executor } from './types.js';

export class ExecutorRegistry {
  private readonly executors = new Map<string, Executor>();

  constructor(executors: Iterable<Executor> = []) {
    for (const executor of executors) this.register(executor);
  }

  register(executor: Executor): void {
    if (typeof executor.id !== 'string' || executor.id === '') {
      throw new WorkflowError('INVALID_RUN_OPTIONS', 'an executor must have a non-empty string id');
    }
    if (this.executors.has(executor.id)) {
      throw new WorkflowError('INVALID_RUN_OPTIONS', `executor "${executor.id}" is already registered`);
    }
    this.executors.set(executor.id, executor);
  }

  get(id: string): Executor | undefined {
    return this.executors.get(id);
  }

  ids(): string[] {
    return [...this.executors.keys()];
  }

  get size(): number {
    return this.executors.size;
  }
}
