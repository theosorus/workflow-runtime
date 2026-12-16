#!/usr/bin/env node
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { commandHelp, isCommand, type Command } from './cli/help.js';
import { listWorkflowRuns } from './cli/history.js';
import { renderHistory, renderInspection } from './cli/journal-view.js';
import { prepareWorkflowResult } from './cli/json-result.js';
import { checkScript, chooseCommand, demoSource, writeStarter } from './cli/onboarding.js';
import { CliOutput } from './cli/output.js';
import { errorBlock, RunView, type RunPayload } from './cli/run-view.js';
import { heading, oneLine, palette, shellArg, terminalText, type Paint } from './cli/terminal.js';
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
import { describeWorkflowGraph } from './script/graph.js';

export interface CliIo {
  /** May return a promise to hold further writes until the destination is ready. */
  stdout: (text: string) => unknown;
  stderr: (text: string) => void;
  terminal?: {
    color: boolean;
    stderrColor?: boolean;
    columns?: () => number;
    choose?: (signal?: AbortSignal) => Promise<string[] | undefined>;
    studio?: (options: { cwd: string; color: boolean; mouse: boolean }, signal?: AbortSignal) => Promise<number>;
  };
}

const DEFAULT_JOURNAL = '.dw/runs';
const commonFlags = ['help', 'format', 'json', 'no-color'];
const executionFlags = ['args', 'executor', 'model', 'permissions', 'events', 'budget', 'concurrency',
  'cwd', 'timeout-ms', 'fail-on-agent-error', 'journal-dir', 'resume-context', 'acknowledge-unconfirmed'];
const commandFlags: Record<Command, readonly string[]> = {
  run: [...executionFlags, 'resume', 'no-journal'],
  resume: executionFlags,
  studio: ['no-mouse'],
  demo: ['events'],
  inspect: ['journal-dir', 'results'],
  runs: ['journal-dir', 'limit'],
  check: [],
  graph: [],
  init: [],
};

const BUILTIN_EXECUTORS: Record<string, () => Executor> = {
  fake: () => new FakeExecutor(),
  'claude-code': () => new ClaudeCodeExecutor(),
  codex: () => new CodexExecutor(),
  opencode: () => new OpenCodeExecutor(),
};

/** Entry point of the `dw` command. Returns the process exit code. */
export async function main(argv: string[], io: CliIo = defaultIo(), signal?: AbortSignal): Promise<number> {
  if (argv.length === 0 && io.terminal?.studio) return openStudio(io, process.cwd(), true, true, signal);
  if (argv.length === 0 && io.terminal?.choose) {
    const chosen = await io.terminal.choose(signal);
    if (!chosen) return 0;
    argv = chosen;
  }

  let parsed: ReturnType<typeof parse>;
  let format: OutputFormat;
  let command: Command | undefined;
  try {
    parsed = parse(argv);
    const first = parsed.positionals[0];
    if (isCommand(first)) command = first;
    format = outputFormat(parsed.values, io.terminal !== undefined);
  } catch (error) {
    return commandError(io, errorInfo(error).message, command);
  }
  const paint = palette(format === 'human' && (io.terminal?.color ?? false) && !parsed.values['no-color']);
  if (parsed.values.help) {
    await io.stdout(commandHelp(paint, command));
    return 0;
  }
  const [given, first, second, ...rest] = parsed.positionals;
  if (!command) {
    if (given) return commandError(io, `Commande inconnue « ${given} ».`);
    io.stderr(commandHelp(paint));
    return 2;
  }
  const allowed = commandFlags[command];
  const unused = Object.keys(parsed.values).find((flag) => !commonFlags.includes(flag) && !allowed.includes(flag));
  if (unused) return commandError(io, `L’option --${unused} ne s’applique pas à cette commande.`, command);

  const length = parsed.positionals.length - 1;
  const expected = command === 'init' || command === 'studio' ? [0, 1] : command === 'resume' ? [2]
    : command === 'runs' || command === 'demo' ? [0] : [1];
  if (!expected.includes(length) || rest.length > 0) {
    return commandError(io, 'Vérifie les arguments de la commande.', command);
  }
  if (command === 'studio') {
    if (parsed.values.json || (parsed.values.format !== undefined && parsed.values.format !== 'human')) {
      return commandError(io, 'Le Studio utilise un écran de terminal interactif.', command);
    }
    return openStudio(io, first ?? process.cwd(), !parsed.values['no-color'], !parsed.values['no-mouse'], signal);
  }
  if (command !== 'run' && command !== 'resume' && command !== 'demo') {
    if (format === 'ndjson') return commandError(io, 'Cette commande accepte human ou json.', command);
    return auxiliary(command, first, parsed.values, { io, paint, format });
  }

  const args = command === 'resume' ? { ...parsed.values, resume: first! } : parsed.values;
  const journalDir = args['journal-dir'];
  if (args['no-journal'] && (journalDir !== undefined || args.resume !== undefined)) {
    return commandError(io, '--no-journal est incompatible avec un journal ou une reprise.', command);
  }
  if (journalDir === '') return commandError(io, '--journal-dir doit désigner un dossier.', command);
  if (command === 'run' && args.resume !== undefined && journalDir === undefined && format !== 'human') {
    return commandError(io, '--resume needs --journal-dir', command);
  }
  const persisted = args['no-journal'] ? undefined : journalDir
    ?? (command === 'resume' || (command === 'run' && format === 'human') ? DEFAULT_JOURNAL : undefined);

  if (command === 'demo') {
    const cwd = await mkdtemp(join(tmpdir(), 'dw-demo-'));
    try {
      return await execute({ script: demoSource, fixedCwd: cwd }, args, persisted, format, io, signal);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }
  return execute({ scriptPath: (command === 'resume' ? second : first)! }, args, persisted, format, io, signal);
}

type OutputFormat = 'human' | 'json' | 'ndjson';
type Values = ReturnType<typeof parse>['values'];
type ScriptInput = { script: string; fixedCwd: string } | { scriptPath: string };

async function execute(
  source: ScriptInput,
  values: Values,
  journalDir: string | undefined,
  format: OutputFormat,
  io: CliIo,
  signal?: AbortSignal,
): Promise<number> {
  const executorIds = values.executor ?? [];
  const unknown = executorIds.filter((id) => !Object.hasOwn(BUILTIN_EXECUTORS, id));
  if (unknown.length > 0) {
    return commandError(io, `unknown executor ${unknown.join(', ')} (known: ${Object.keys(BUILTIN_EXECUTORS).join(', ')})`, 'run');
  }

  const machine = format === 'human' ? undefined : new CliOutput((text) => io.stdout(text), format === 'ndjson', (message) => io.stderr(message));
  const output = machine ?? new RunView({
    color: (io.terminal?.color ?? false) && !values['no-color'],
    stderrColor: (io.terminal?.stderrColor ?? io.terminal?.color ?? false) && !values['no-color'],
    stdout: (text) => io.stdout(text),
    stderr: (text) => io.stderr(text),
    ...(io.terminal?.columns && !values['no-color'] ? { columns: io.terminal.columns } : {}),
    ...(values.model !== undefined ? { model: values.model } : {}),
    ...(journalDir === undefined ? {} : { journalDir }),
  });
  let options: Awaited<ReturnType<typeof readOptions>>;
  try {
    options = await readOptions(values);
  } catch (error) {
    return output.finish({ error: { code: 'INVALID_ARGS', message: errorInfo(error).message } }, 'failed', 1);
  }

  if (machine && executorIds.length === 0 && 'scriptPath' in source) {
    io.stderr('dw: no --executor given, agents run on the fake executor\n');
  }
  const ids = executorIds.length === 0 ? ['fake'] : [...new Set(executorIds)];
  const executors = ids.map((id) => (BUILTIN_EXECUTORS[id] as () => Executor)());
  const runSignal = machine && format === 'ndjson'
    ? AbortSignal.any(signal === undefined ? [machine.controller.signal] : [signal, machine.controller.signal])
    : signal;
  let payload: RunPayload;
  let status: RunStatus;
  let exitCode: number;
  try {
    let result: ReturnType<typeof prepareWorkflowResult>;
    const run = await runWorkflow({
      ...('scriptPath' in source ? source : { script: source.script }),
      ...options,
      ...('fixedCwd' in source ? { cwd: source.fixedCwd } : {}),
      executors,
      defaultExecutor: ids[0] as string,
      ...(journalDir === undefined ? {} : { journalDir }),
      ...(values.resume === undefined ? {} : { resumeFrom: values.resume }),
      onEvent: output.onEvent,
      ...(runSignal === undefined ? {} : { signal: runSignal }),
      validateResult(value) { result = prepareWorkflowResult(value); },
    });
    const partialFailure = values['fail-on-agent-error'] === true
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

function commandError(io: CliIo, message: string, command?: Command): number {
  const usage = command ? `dw ${command} --help` : 'dw --help';
  io.stderr(`dw  ${oneLine(message)}\n    Aide  ${usage}\n`);
  return 2;
}

async function openStudio(io: CliIo, cwd: string, color: boolean, mouse: boolean, signal?: AbortSignal): Promise<number> {
  const terminal = io.terminal;
  if (!terminal?.studio) return commandError(io, 'Ouvre le Studio dans un terminal interactif.', 'studio');
  try {
    return await terminal.studio({ cwd, color: terminal.color && color, mouse }, signal);
  } catch (error) {
    io.stderr(`dw  ${oneLine(errorInfo(error).message)}\n`);
    return 1;
  }
}

function outputFormat(values: Values, interactive: boolean): OutputFormat {
  const requested = values.format;
  if (requested !== undefined && requested !== 'human' && requested !== 'json' && requested !== 'ndjson') {
    throw new Error('--format accepte human, json ou ndjson.');
  }
  if ((values.events && (values.json || (requested !== undefined && requested !== 'ndjson')))
    || (values.json && requested !== undefined && requested !== 'json')) {
    throw new Error('Choisis un seul mode de sortie avec --format, --json ou --events.');
  }
  return requested ?? (values.events ? 'ndjson' : values.json || !interactive ? 'json' : 'human');
}

async function auxiliary(
  command: 'init' | 'check' | 'graph' | 'runs' | 'inspect',
  argument: string | undefined,
  values: Values,
  { io, paint, format }: { io: CliIo; paint: Paint; format: 'human' | 'json' },
): Promise<number> {
  const send = (value: object, rendered: () => string) => io.stdout(format === 'human'
    ? rendered()
    : `${JSON.stringify(value, null, 2)}\n`);
  const journalDir = values['journal-dir'] ?? DEFAULT_JOURNAL;
  try {
    if (journalDir === '') throw new Error('--journal-dir doit désigner un dossier.');
    switch (command) {
      case 'init': {
        const path = argument ?? 'workflow.js';
        await writeStarter(path);
        const commandPath = terminalText(shellArg(path.startsWith('-') ? `./${path}` : path));
        await send({ path }, () => [
          '',
          heading(paint, 'Workflow créé'),
          `  ${oneLine(path)}`,
          '',
          `  Vérifier  ${paint(`dw check ${commandPath}`, 'accent')}`,
          `  Simuler   ${paint(`dw run ${commandPath} --executor fake`, 'accent')}`,
          '',
        ].join('\n'));
        break;
      }
      case 'check': {
        const path = argument!;
        const meta = await checkScript(path);
        await send({ path, meta }, () => [
          '',
          `${paint('✓', 'success')}  ${heading(paint, 'Script valide')}`,
          `   ${oneLine(meta.name)}  ·  ${oneLine(path)}`,
          `   ${oneLine(meta.description)}`,
          ...(meta.phases ?? []).map((phase) => `   · ${oneLine(phase.title)}`),
          '',
        ].join('\n'));
        break;
      }
      case 'runs': {
        const limit = positiveInteger(values.limit, '--limit') ?? 15;
        const entries = await listWorkflowRuns(journalDir, limit);
        await send({ version: 1, runs: entries }, () => renderHistory(entries, journalDir, paint));
        break;
      }
      case 'graph': {
        const graph = await describeWorkflowGraph(argument!);
        await send(graph, () => `${JSON.stringify(graph, null, 2)}\n`);
        break;
      }
      case 'inspect': {
        const snapshot = await inspectWorkflowRun({ runId: argument!, journalDir, includeResults: values.results === true });
        await send(snapshot, () => renderInspection(snapshot, paint));
        break;
      }
    }
    return 0;
  } catch (error) {
    const payload = describeFailure(error);
    if (command === 'init' && errorInfo(error).code === 'EEXIST') {
      payload.error = { code: 'EEXIST', message: `Le fichier ${argument ?? 'workflow.js'} existe déjà. Choisis un autre nom.` };
    }
    await send(payload, () => `\n${errorBlock(payload.error ?? { message: errorInfo(error).message }, paint)}\n`);
    return 1;
  }
}

function parse(argv: string[]) {
  return parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      args: { type: 'string' },
      executor: { type: 'string', multiple: true },
      model: { type: 'string' },
      permissions: { type: 'string' },
      events: { type: 'boolean' },
      format: { type: 'string' },
      json: { type: 'boolean' },
      'no-color': { type: 'boolean' },
      'no-mouse': { type: 'boolean' },
      results: { type: 'boolean' },
      limit: { type: 'string' },
      budget: { type: 'string' },
      concurrency: { type: 'string' },
      cwd: { type: 'string' },
      'timeout-ms': { type: 'string' },
      'fail-on-agent-error': { type: 'boolean' },
      'journal-dir': { type: 'string' },
      'no-journal': { type: 'boolean' },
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
  if (values.model !== undefined) {
    if (values.permissions !== undefined) throw new Error('--model et --permissions sont incompatibles.');
    const executor = values.executor?.[0];
    if (!executor || executor === 'fake' || values.executor?.length !== 1) {
      throw new Error('--model nécessite un seul harnais réel choisi avec --executor.');
    }
    const model = values.model.trim();
    if (!model) throw new Error('--model doit contenir un identifiant de modèle.');
    permissionsConfig = validatePermissionsConfig({ executors: { [executor]: { enabled: true, models: [model], defaultModel: model } } });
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

function describeFailure(error: unknown): RunPayload {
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
  const isTty = process.stdout.isTTY === true;
  const smartTerminal = process.env['TERM'] !== 'dumb';
  const color = smartTerminal && process.env['NO_COLOR'] === undefined;
  const columns = isTty && process.stderr.isTTY && smartTerminal && !process.env['CI']
    ? () => process.stderr.columns || 80 : undefined;
  const choose = isTty && process.stdin.isTTY
    ? (signal?: AbortSignal) => chooseCommand(process.stdin, process.stdout, signal, color) : undefined;
  const studio = choose && smartTerminal
    ? async (settings: { cwd: string; color: boolean; mouse: boolean }, signal?: AbortSignal) => (await import('./cli/studio/index.js')).startStudio({
      ...settings, input: process.stdin, output: process.stdout,
      execute: (argv, io, runSignal) => main(argv, io, runSignal),
      ...(signal === undefined ? {} : { signal }),
    }) : undefined;
  return {
    stdout: (text) => new Promise<void>((resolve, reject) => {
      process.stdout.write(text, (error) => { if (error) reject(error); else resolve(); });
    }),
    stderr: (text) => process.stderr.write(text),
    ...(isTty ? { terminal: {
      color,
      stderrColor: color && process.stderr.isTTY === true,
      ...(columns === undefined ? {} : { columns }),
      ...(choose === undefined ? {} : { choose }),
      ...(studio === undefined ? {} : { studio }),
    } } : {}),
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
    process.stderr.write(`dw: unhandled rejection in the workflow: ${oneLine(errorInfo(reason).message)}\n`);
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
      process.stderr.write(`dw: ${oneLine(errorInfo(error).message)}\n`);
      process.exitCode = signalExitCode ?? 1;
    },
  ).finally(() => {
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', terminate);
  });
}
