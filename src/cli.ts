#!/usr/bin/env node
import { readFile, stat } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { prepareWorkflowResult } from './cli/json-result.js';
import { CliOutput } from './cli/output.js';
import { ScriptLoadError, WorkflowError, errorInfo } from './errors.js';
import type { RunStatus } from './events/types.js';
import { validatePermissionsConfig, type PermissionsConfig } from './executor/authorization.js';
import { ClaudeCodeExecutor } from './executor/claude-code.js';
import { CodexExecutor } from './executor/codex.js';
import { FakeExecutor } from './executor/fake.js';
import { OpenCodeExecutor } from './executor/opencode.js';
import type { Executor } from './executor/types.js';
import { inspectWorkflowRun } from './journal/inspect.js';
import { RunFailedError, runWorkflow } from './run.js';

export interface CliIo {
  /** May return a promise to hold further writes until the destination is ready. */
  stdout: (text: string) => unknown;
  stderr: (text: string) => void;
}

const USAGE = `Usage: dw run <script> [--args <json|@file>] [--executor <id>]... [--permissions <json|@file>]
              [--journal-dir <dir> [--resume <runId>]] [--events]
       dw inspect <runId> --journal-dir <dir> [--results]

Runs a workflow script and prints the run as JSON.
  --executor <id>        harness of the agents: claude-code, codex, opencode or fake
                         (repeatable; the first one is the default executor;
                         default: fake, which spends nothing)
  --permissions <json>   allowed executors and models (D5):
                         {"executors":{"<id>":{"enabled":true,"models":"*"}}}
  --events               stream versioned NDJSON, ending with a run.result record
  --budget <tokens>      stop starting agents once this many output tokens are spent
  --concurrency <count>  maximum agents running at once
  --cwd <dir>            working directory of the agents
  --timeout-ms <ms>      time limit for the run
  --fail-on-agent-error  return exit code 1 if an agent or combinator branch errored
  --journal-dir <dir>    persist the run in <dir>/<runId>/journal.jsonl
  --resume <runId>       resume that run from its journal (needs --journal-dir);
                         saved results are reused where it is safe (D15)
  --resume-context <id>  non-secret revision of inputs or the harness profile
  --acknowledge-unconfirmed  resume despite an earlier unconfirmed stop`;

const BUILTIN_EXECUTORS: Record<string, () => Executor> = {
  fake: () => new FakeExecutor(),
  'claude-code': () => new ClaudeCodeExecutor(),
  codex: () => new CodexExecutor(),
  opencode: () => new OpenCodeExecutor(),
};

/** Entry point of the `dw` command. Returns the process exit code. */
export async function main(argv: string[], io: CliIo = defaultIo(), signal?: AbortSignal): Promise<number> {
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(argv);
  } catch (error) {
    io.stderr(`${errorInfo(error).message}\n\n${USAGE}\n`);
    return 2;
  }
  if (parsed.values.help) {
    await io.stdout(`${USAGE}\n`);
    return 0;
  }
  const [command, scriptPath, ...rest] = parsed.positionals;
  if (scriptPath === undefined || rest.length > 0) {
    io.stderr(`${USAGE}\n`);
    return 2;
  }
  if (command === 'inspect') {
    const journalDir = parsed.values['journal-dir'];
    if (journalDir === undefined) {
      io.stderr(`dw inspect requires --journal-dir\n\n${USAGE}\n`);
      return 2;
    }
    let snapshot: object;
    try {
      snapshot = await inspectWorkflowRun({ runId: scriptPath, journalDir, includeResults: parsed.values.results === true });
    } catch (error) {
      await io.stdout(`${JSON.stringify(describeFailure(error), null, 2)}\n`);
      return 1;
    }
    await io.stdout(`${JSON.stringify(snapshot, null, 2)}\n`);
    return 0;
  }
  if (command !== 'run' || parsed.values.results === true) {
    io.stderr(`${USAGE}\n`);
    return 2;
  }

  const executorIds = parsed.values.executor ?? [];
  const unknown = executorIds.filter((id) => !Object.hasOwn(BUILTIN_EXECUTORS, id));
  if (unknown.length > 0) {
    io.stderr(`unknown executor ${unknown.join(', ')} (known: ${Object.keys(BUILTIN_EXECUTORS).join(', ')})\n\n${USAGE}\n`);
    return 2;
  }

  const journalDir = parsed.values['journal-dir'];
  const resumeFrom = parsed.values.resume;
  if (resumeFrom !== undefined && journalDir === undefined) {
    io.stderr(`--resume needs --journal-dir\n\n${USAGE}\n`);
    return 2;
  }

  const events = parsed.values.events === true;
  const output = new CliOutput((text) => io.stdout(text), events, (message) => io.stderr(message));
  let options: Awaited<ReturnType<typeof readOptions>>;
  try {
    options = await readOptions(parsed.values);
  } catch (error) {
    return output.finish({ error: { code: 'INVALID_ARGS', message: errorInfo(error).message } }, 'failed', 1);
  }

  if (executorIds.length === 0) io.stderr('dw: no --executor given, agents run on the fake executor\n');
  const ids = executorIds.length === 0 ? ['fake'] : [...new Set(executorIds)];
  const executors = ids.map((id) => (BUILTIN_EXECUTORS[id] as () => Executor)());
  const runSignal = events
    ? AbortSignal.any(signal === undefined ? [output.controller.signal] : [signal, output.controller.signal])
    : signal;
  let payload: object;
  let status: RunStatus;
  let exitCode: number;
  try {
    let result: ReturnType<typeof prepareWorkflowResult>;
    const run = await runWorkflow({
      scriptPath,
      ...options,
      executors,
      defaultExecutor: ids[0] as string,
      ...(journalDir === undefined ? {} : { journalDir }),
      ...(resumeFrom === undefined ? {} : { resumeFrom }),
      onEvent: output.onEvent,
      ...(runSignal === undefined ? {} : { signal: runSignal }),
      validateResult(value) { result = prepareWorkflowResult(value); },
    });
    const partialFailure = parsed.values['fail-on-agent-error'] === true
      && (run.issues.length > 0 || run.agents.some((agent) => agent.status === 'error'));
    status = 'completed';
    exitCode = partialFailure ? 1 : 0;
    payload = {
      ...run,
      result,
      ...(partialFailure ? { status, error: { code: 'PARTIAL_FAILURE', message: 'an agent or combinator branch failed' } } : {}),
    };
  } catch (error) {
    status = error instanceof RunFailedError ? error.status : 'failed';
    const reason: unknown = signal?.reason;
    exitCode = status === 'aborted' && (reason === 130 || reason === 143) ? reason : 1;
    payload = describeFailure(error);
  } finally {
    await Promise.all(executors.map((executor) => executor.close?.().catch(() => undefined)));
  }
  return output.finish(payload, status, exitCode);
}

function parse(argv: string[]) {
  return parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      args: { type: 'string' },
      executor: { type: 'string', multiple: true },
      permissions: { type: 'string' },
      events: { type: 'boolean' },
      results: { type: 'boolean' },
      budget: { type: 'string' },
      concurrency: { type: 'string' },
      cwd: { type: 'string' },
      'timeout-ms': { type: 'string' },
      'fail-on-agent-error': { type: 'boolean' },
      'journal-dir': { type: 'string' },
      resume: { type: 'string' },
      'resume-context': { type: 'string' },
      'acknowledge-unconfirmed': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
}

async function readOptions(values: ReturnType<typeof parse>['values']) {
  const budget = positiveInteger(values.budget, '--budget');
  const concurrency = positiveInteger(values.concurrency, '--concurrency');
  const timeoutMs = positiveInteger(values['timeout-ms'], '--timeout-ms');
  const cwd = values.cwd;
  if (cwd !== undefined) {
    const directory = cwd === '' ? undefined : await stat(cwd).catch(() => undefined);
    if (!directory?.isDirectory()) throw new Error('--cwd must name an existing directory');
  }
  const acknowledgeUnconfirmed = values['acknowledge-unconfirmed'];
  const resumeContext = values['resume-context'];
  if (acknowledgeUnconfirmed && values.resume === undefined) throw new Error('--acknowledge-unconfirmed needs --resume');

  const args = values.args === undefined ? undefined : await readJson(values.args, '--args');
  let permissionsConfig: PermissionsConfig | undefined;
  if (values.permissions !== undefined) {
    permissionsConfig = validatePermissionsConfig(await readJson(values.permissions, '--permissions'));
  }
  return {
    args,
    ...(permissionsConfig === undefined ? {} : { permissionsConfig }),
    ...(budget === undefined ? {} : { budget }),
    ...(concurrency === undefined ? {} : { concurrency }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(acknowledgeUnconfirmed === undefined ? {} : { acknowledgeUnconfirmed }),
    ...(resumeContext === undefined ? {} : { resumeContext }),
  };
}

function positiveInteger(value: string | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`${flag} must be a positive integer`);
  }
  return parsed;
}

/** `--args` and `--permissions` take inline JSON, or @path to a JSON file. */
async function readJson(value: string, flag: string): Promise<unknown> {
  const text = value.startsWith('@') ? await readFile(value.slice(1), 'utf8') : value;
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new Error(`${flag} is not valid JSON: ${errorInfo(error).message}`);
  }
}

function describeFailure(error: unknown): object {
  if (error instanceof ScriptLoadError) {
    return { error: { code: error.code, message: error.message, issues: error.issues } };
  }
  if (error instanceof RunFailedError) {
    return {
      runId: error.runId,
      executionId: error.executionId,
      status: error.status,
      error: { code: error.code, message: error.message, ...(error.scriptStack ? { stack: error.scriptStack } : {}) },
      usage: error.usage,
      logs: error.logs,
      agents: error.agents,
      issues: error.issues,
      racyScopes: error.racyScopes,
    };
  }
  if (error instanceof WorkflowError) return { error: { code: error.code, message: error.message } };
  return { error: { message: errorInfo(error).message } };
}

function defaultIo(): CliIo {
  return {
    stdout: (text) => new Promise<void>((resolve, reject) => {
      process.stdout.write(text, (error) => { if (error) reject(error); else resolve(); });
    }),
    stderr: (text) => process.stderr.write(text),
  };
}

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  // The stream can also emit an error after notifying the write callback.
  process.stdout.on('error', () => {});
  // A script promise nobody handles must not crash the CLI.
  process.on('unhandledRejection', (reason) => {
    process.stderr.write(`dw: unhandled rejection in the workflow: ${errorInfo(reason).message}\n`);
  });
  const controller = new AbortController();
  let signalExitCode: number | undefined;
  const interrupt = () => {
    signalExitCode = 130;
    controller.abort(signalExitCode);
  };
  const terminate = () => {
    signalExitCode = 143;
    controller.abort(signalExitCode);
  };
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', terminate);
  main(process.argv.slice(2), defaultIo(), controller.signal).then(
    (code) => {
      process.exitCode = signalExitCode ?? code;
    },
    (error: unknown) => {
      process.stderr.write(`dw: ${errorInfo(error).message}\n`);
      process.exitCode = signalExitCode ?? 1;
    },
  ).finally(() => {
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', terminate);
  });
}
