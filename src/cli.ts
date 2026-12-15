#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { ScriptLoadError, WorkflowError, errorInfo } from './errors.js';
import { validatePermissionsConfig, type PermissionsConfig } from './executor/authorization.js';
import { ClaudeCodeExecutor } from './executor/claude-code.js';
import { FakeExecutor } from './executor/fake.js';
import { OpenCodeExecutor } from './executor/opencode.js';
import type { Executor } from './executor/types.js';
import { RunFailedError, runWorkflow } from './run.js';

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

const USAGE = `Usage: dw run <script> [--args <json|@file>] [--executor <id>]... [--permissions <json|@file>]
              [--journal-dir <dir> [--resume <runId>]]

Runs a workflow script and prints the run as JSON.
  --executor <id>        harness of the agents: claude-code, opencode or fake
                         (repeatable; the first one is the default executor;
                         default: fake, which spends nothing)
  --permissions <json>   allowed executors and models (D5):
                         {"executors":{"<id>":{"enabled":true,"models":"*"}}}
  --journal-dir <dir>    persist the run in <dir>/<runId>/journal.jsonl
  --resume <runId>       resume that run from its journal (needs --journal-dir);
                         saved results are reused where it is safe (D15)`;

const BUILTIN_EXECUTORS: Record<string, () => Executor> = {
  fake: () => new FakeExecutor(),
  'claude-code': () => new ClaudeCodeExecutor(),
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
    io.stdout(`${USAGE}\n`);
    return 0;
  }
  const [command, scriptPath, ...rest] = parsed.positionals;
  if (command !== 'run' || scriptPath === undefined || rest.length > 0) {
    io.stderr(`${USAGE}\n`);
    return 2;
  }

  let args: unknown;
  let permissionsConfig: PermissionsConfig | undefined;
  try {
    args = parsed.values.args === undefined ? undefined : await readJson(parsed.values.args, '--args');
    if (parsed.values.permissions !== undefined) {
      permissionsConfig = validatePermissionsConfig(await readJson(parsed.values.permissions, '--permissions'));
    }
  } catch (error) {
    io.stdout(`${JSON.stringify({ error: { code: 'INVALID_ARGS', message: errorInfo(error).message } }, null, 2)}\n`);
    return 1;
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

  if (executorIds.length === 0) io.stderr('dw: no --executor given, agents run on the fake executor\n');
  const ids = executorIds.length === 0 ? ['fake'] : [...new Set(executorIds)];
  const executors = ids.map((id) => (BUILTIN_EXECUTORS[id] as () => Executor)());
  try {
    const run = await runWorkflow({
      scriptPath,
      args,
      executors,
      defaultExecutor: ids[0] as string,
      ...(permissionsConfig === undefined ? {} : { permissionsConfig }),
      ...(journalDir === undefined ? {} : { journalDir }),
      ...(resumeFrom === undefined ? {} : { resumeFrom }),
      ...(signal === undefined ? {} : { signal }),
    });
    io.stdout(`${JSON.stringify(run, null, 2)}\n`);
    return 0;
  } catch (error) {
    io.stdout(`${JSON.stringify(describeFailure(error), null, 2)}\n`);
    return 1;
  } finally {
    await Promise.all(executors.map((executor) => executor.close?.().catch(() => undefined)));
  }
}

function parse(argv: string[]) {
  return parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      args: { type: 'string' },
      executor: { type: 'string', multiple: true },
      permissions: { type: 'string' },
      'journal-dir': { type: 'string' },
      resume: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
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

function describeFailure(error: unknown): unknown {
  if (error instanceof ScriptLoadError) {
    return { error: { code: error.code, message: error.message, issues: error.issues } };
  }
  if (error instanceof RunFailedError) {
    return {
      runId: error.runId,
      status: error.status,
      error: { code: error.code, message: error.message, ...(error.scriptStack ? { stack: error.scriptStack } : {}) },
      usage: error.usage,
      logs: error.logs,
      agents: error.agents,
    };
  }
  if (error instanceof WorkflowError) return { error: { code: error.code, message: error.message } };
  return { error: { message: errorInfo(error).message } };
}

function defaultIo(): CliIo {
  return {
    stdout: (text) => process.stdout.write(text),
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
  // A script promise nobody handles must not crash the CLI.
  process.on('unhandledRejection', (reason) => {
    process.stderr.write(`dw: unhandled rejection in the workflow: ${errorInfo(reason).message}\n`);
  });
  const controller = new AbortController();
  let signalExitCode: number | undefined;
  const interrupt = () => {
    signalExitCode = 130;
    controller.abort();
  };
  const terminate = () => {
    signalExitCode = 143;
    controller.abort();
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
