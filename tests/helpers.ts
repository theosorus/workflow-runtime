import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeExecutor } from '../src/executor/fake.js';
import type { RunEvent, RunEventOf, RunEventType } from '../src/events/types.js';
import { NoReuseJournal } from '../src/journal/no-reuse.js';
import { RunFailedError, runWorkflow, type RunResult, type RunWorkflowOptions } from '../src/run.js';

export const META = "export const meta = { name: 'test', description: 'test workflow' }";

/** A script made of the test meta and a body. */
export function script(body: string): string {
  return `${META}\n${body}`;
}

export type TestRunOptions = Partial<RunWorkflowOptions> & { executor?: FakeExecutor };

export interface TestRun extends Omit<RunResult, 'journal'> {
  executor: FakeExecutor;
  events: RunEvent[];
  journal: NoReuseJournal;
}

function prepare(body: string, options: TestRunOptions) {
  const { executor: given, ...rest } = options;
  const executor = given ?? new FakeExecutor();
  const events: RunEvent[] = [];
  const journal = rest.journal instanceof NoReuseJournal ? rest.journal : new NoReuseJournal();
  const runOptions: RunWorkflowOptions = {
    script: script(body),
    executors: [executor],
    journal,
    ...rest,
    onEvent: (event) => {
      events.push(event);
      rest.onEvent?.(event);
    },
  };
  return { executor, events, journal, runOptions };
}

/** Runs a script body with a FakeExecutor and records the events. */
export async function run(body: string, options: TestRunOptions = {}): Promise<TestRun> {
  const { executor, events, journal, runOptions } = prepare(body, options);
  const result = await runWorkflow(runOptions);
  return { ...result, executor, events, journal };
}

/** Runs a script body that must fail, and returns the error. */
export async function runFailing(
  body: string,
  options: TestRunOptions = {},
): Promise<{ error: RunFailedError; executor: FakeExecutor; events: RunEvent[]; journal: NoReuseJournal }> {
  const { executor, events, journal, runOptions } = prepare(body, options);
  try {
    await runWorkflow(runOptions);
  } catch (error) {
    if (error instanceof RunFailedError) return { error, executor, events, journal };
    throw error;
  }
  throw new Error('the run was expected to fail');
}

export function eventsOf<T extends RunEventType>(events: RunEvent[], type: T): RunEventOf<T>[] {
  return events.filter((event): event is RunEventOf<T> => event.type === type);
}

export async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'dw-test-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
