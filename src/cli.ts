#!/usr/bin/env node
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { buildWorkflowTurn, PROJECT_TOOLS, validateBuilderRequest } from './cli/builder.js';
import { createSimulatedBuilder } from './cli/builder-simulator.js';
import { commandHelp, commandUsage, isCommand, type Command } from './cli/help.js';
import { listWorkflowRuns } from './cli/history.js';
import { renderHistory, renderInspection } from './cli/journal-view.js';
import { prepareWorkflowResult } from './cli/json-result.js';
import { checkScript, chooseCommand, demoSourceFor, writeStarter } from './cli/onboarding.js';
import { CliOutput } from './cli/output.js';
import { errorBlock, RunView, type RunPayload } from './cli/run-view.js';
import { heading, oneLine, palette, shellArg, terminalText, type Paint } from './cli/terminal.js';
import { ScriptLoadError, WorkflowError, errorInfo, resolveLanguage, type Diagnostic } from './errors.js';
import { currentLocale, displayMessage, localizeDescriptor, t, withLocale, type Language, type MessageParams } from './i18n.js';
import type { RunStatus } from './events/types.js';
import { createAuthorizer, validatePermissionsConfig, type PermissionsConfig } from './executor/authorization.js';
import { BUILTIN_EXECUTOR_IDS, createBuiltinExecutor, HARNESS_CONFIG_ENV, readHarnessConfiguration } from './executor/configuration.js';
import { discoverModels } from './executor/model-catalog.js';
import type { Executor } from './executor/types.js';
import { inspectWorkflowRun } from './journal/inspect.js';
import { RunFailedError, runWorkflow } from './run.js';
import { RunTrace } from './telemetry/run-trace.js';
import { BUILDER_PROJECT, TRACES_SESSION_ENV, tracerFromEnvironment, WORKFLOW_PROJECT, type Tracer } from './telemetry/tracer.js';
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
    studio?: (options: { cwd: string; color: boolean; mouse: boolean; locale: Language }, signal?: AbortSignal) => Promise<number>;
  };
}

const DEFAULT_JOURNAL = '.dw/runs';
type ProfileEnvironment = string | ((needed: boolean) => string | undefined);
const commonFlags = ['help', 'format', 'json', 'no-color', 'lang'];
const executionFlags = ['args', 'executor', 'simulate', 'model', 'permissions', 'events', 'budget', 'concurrency',
  'cwd', 'timeout-ms', 'stall-ms', 'fail-on-agent-error', 'journal-dir', 'resume-context', 'acknowledge-unconfirmed', 'trust-read-only'];
const commandFlags: Record<Command, readonly string[]> = {
  run: [...executionFlags, 'resume', 'no-journal'],
  resume: executionFlags,
  studio: ['no-mouse'],
  demo: ['events'],
  inspect: ['journal-dir', 'results'],
  runs: ['journal-dir', 'limit'],
  check: [],
  graph: [],
  builder: ['request', 'executor', 'model', 'permissions', 'budget', 'timeout-ms', 'cwd'],
  models: ['executor', 'timeout-ms'],
  init: [],
};

/** Entry point of the `dw` command. Returns the process exit code. */
export async function main(argv: string[], io: CliIo = defaultIo(), signal?: AbortSignal, profileEnvironment?: ProfileEnvironment): Promise<number> {
  let locale: Language;
  try {
    locale = cliLanguage(argv);
  } catch (error) {
    const info = errorInfo(error);
    if (info.code === 'INVALID_LANGUAGE' && io.terminal === undefined && !humanRequested(argv)) {
      await io.stdout(`${JSON.stringify({ version: 1, error: info }, null, 2)}\n`);
      return 2;
    }
    const code = info.code === undefined ? '' : `[${info.code}] `;
    return commandError(io, `${code}${displayMessage(info)}`, commandName(argv));
  }
  return withLocale(locale, () => mainLocalized(argv, io, signal, profileEnvironment));
}

function cliLanguage(argv: string[]): Language {
  try {
    const { values } = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: false,
      options: { lang: { type: 'string' } },
    });
    return resolveLanguage(values.lang ?? process.env.DW_LANG ?? currentLocale());
  } catch (error) {
    if (error instanceof WorkflowError && error.code === 'INVALID_LANGUAGE') throw error;
    const detail = errorInfo(error).message;
    throw new WorkflowError('INVALID_ARGS', detail, { messageKey: 'cli.parse', params: { detail } });
  }
}

function commandName(argv: string[]): Command | undefined {
  return argv.find((argument): argument is Command => isCommand(argument));
}

function humanRequested(argv: string[]): boolean {
  return argv.includes('--format=human')
    || (argv.includes('--format') && argv[argv.indexOf('--format') + 1] === 'human');
}

async function mainLocalized(argv: string[], io: CliIo, signal?: AbortSignal, profileEnvironment?: ProfileEnvironment): Promise<number> {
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
    const info = errorInfo(error);
    const failure = error instanceof WorkflowError ? error : invalidArgs(info.message, 'cli.parse', { detail: info.message });
    return commandError(io, displayMessage(failure), command);
  }
  const paint = palette(format === 'human' && (io.terminal?.color ?? false) && !parsed.values['no-color']);
  if (parsed.values.help) {
    await io.stdout(commandHelp(paint, command));
    return 0;
  }
  const [given, first, second, ...rest] = parsed.positionals;
  if (!command) {
    if (given) return commandError(io, t('cli.unknownCommand', { command: given }));
    io.stderr(commandHelp(paint));
    return 2;
  }
  const allowed = commandFlags[command];
  const unused = Object.keys(parsed.values).find((flag) => !commonFlags.includes(flag) && !allowed.includes(flag));
  if (unused) return commandError(io, t('cli.unusedOption', { flag: unused }), command);

  const length = parsed.positionals.length - 1;
  const expected = command === 'init' || command === 'studio' ? [0, 1] : command === 'resume' ? [2]
    : command === 'runs' || command === 'demo' || command === 'builder' || command === 'models' ? [0] : [1];
  if (!expected.includes(length) || rest.length > 0) {
    const key = length < Math.min(...expected) ? 'cli.missingArgument' : 'cli.extraArgument';
    return commandError(io, t(key, { usage: commandUsage(command) }), command);
  }
  if (command === 'studio') {
    if (parsed.values.json || (parsed.values.format !== undefined && parsed.values.format !== 'human')) {
      return commandError(io, t('cli.studioInteractive'), command);
    }
    return openStudio(io, first ?? process.cwd(), !parsed.values['no-color'], !parsed.values['no-mouse'], signal);
  }
  if (command === 'builder') {
    return executeBuilder(parsed.values, { io, paint, format }, profileEnvironment, signal);
  }
  if (command === 'models') {
    if (format === 'ndjson') return commandError(io, t('cli.humanOrJson'), command);
    return executeModels(parsed.values, { io, paint, format }, profileEnvironment, signal);
  }
  if (command !== 'run' && command !== 'resume' && command !== 'demo') {
    if (format === 'ndjson') return commandError(io, t('cli.humanOrJson'), command);
    return auxiliary(command, first, parsed.values, { io, paint, format });
  }

  const args = command === 'resume' ? { ...parsed.values, resume: first! } : parsed.values;
  const journalDir = args['journal-dir'];
  if (args['no-journal'] && (journalDir !== undefined || args.resume !== undefined)) {
    return commandError(io, t('cli.noJournalConflict'), command);
  }
  if (journalDir === '') return commandError(io, t('cli.journalDirectory'), command);
  if (command === 'run' && args.resume !== undefined && journalDir === undefined && format !== 'human') {
    return commandError(io, t('cli.resumeNeedsJournal'), command);
  }
  const persisted = args['no-journal'] ? undefined : journalDir
    ?? (command === 'resume' || (command === 'run' && format === 'human') ? DEFAULT_JOURNAL : undefined);

  if (command === 'demo') {
    const cwd = await mkdtemp(join(tmpdir(), 'dw-demo-'));
    try {
      return await execute({ script: demoSourceFor(), fixedCwd: cwd }, args, persisted, format, io, signal, profileEnvironment);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }
  return execute({ scriptPath: (command === 'resume' ? second : first)! }, args, persisted, format, io, signal, profileEnvironment);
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
  profileEnvironment?: ProfileEnvironment,
): Promise<number> {
  const simulate = values.simulate === true;
  const executorIds = values.executor ?? [];
  const unknown = executorIds.filter((id) => !(BUILTIN_EXECUTOR_IDS as readonly string[]).includes(id));
  if (unknown.length > 0) {
    return commandError(io, t('cli.unknownExecutor', { executors: unknown.join(', '), known: BUILTIN_EXECUTOR_IDS.join(', ') }), 'run');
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
    locale: currentLocale(),
  });
  const ids = executorIds.length === 0 ? ['fake'] : [...new Set(executorIds)];
  let options: Awaited<ReturnType<typeof readOptions>>;
  let executors: Executor[];
  try {
    if (simulate && (executorIds.some((id) => id !== 'fake') || values.model !== undefined || values.permissions !== undefined)) {
      throw new WorkflowError('INVALID_ARGS', '--simulate utilise les déclarations du script. Retire les options de harnais réel, --model et --permissions.', {
        messageKey: 'cli.simulateOptions',
      });
    }
    options = await readOptions(values);
    if (simulate) {
      if (typeof profileEnvironment === 'function') profileEnvironment(false);
      executors = [];
    } else {
      const profile = profileConfiguration(profileEnvironment);
      executors = ids.map((id) => createBuiltinExecutor(id, profile));
    }
  } catch (error) {
    const info = errorInfo(error);
    const failure = localizeDescriptor({
      ...info,
      code: 'INVALID_ARGS',
    }, currentLocale(), info.origin ?? 'runtime');
    return output.finish({ ...(simulate ? { simulated: true } : {}), error: failure }, 'failed', 1);
  }

  if (machine && !simulate && executorIds.length === 0 && 'scriptPath' in source) {
    io.stderr(`${t('cli.noExecutorWarning')}\n`);
  }
  const runSignal = machine && format === 'ndjson'
    ? AbortSignal.any(signal === undefined ? [machine.controller.signal] : [signal, machine.controller.signal])
    : signal;
  const tracer = simulate ? undefined : tracerFromEnvironment(process.env, WORKFLOW_PROJECT, traceFailure(io));
  const trace = tracer === undefined ? undefined : new RunTrace(tracer, { input: options.args });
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
      simulate,
      locale: currentLocale(),
      knownExecutors: BUILTIN_EXECUTOR_IDS,
      defaultExecutor: ids[0] as string,
      ...(journalDir === undefined ? {} : { journalDir }),
      ...(values.resume === undefined ? {} : { resumeFrom: values.resume }),
      onEvent: output.onEvent,
      ...(trace === undefined ? {} : { trace }),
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
      ...(partialFailure ? { status, error: localizeDescriptor({ code: 'PARTIAL_FAILURE', message: 'an agent or combinator branch failed' }) } : {}),
    };
  } catch (error) {
    status = error instanceof RunFailedError ? error.status : 'failed';
    const reason: unknown = signal?.reason;
    exitCode = status === 'aborted' && (reason === 130 || reason === 143) ? reason : 1;
    payload = { ...(simulate ? { simulated: true } : {}), ...describeFailure(error) };
  } finally {
    await Promise.all(executors.map((executor) => executor.close?.().catch(() => undefined)));
  }
  trace?.finish(status === 'completed' ? { output: payload.result } : {});
  await tracer?.close();
  return output.finish(payload, status, exitCode);
}

/** An unreachable trace receiver is said once on stderr; the run goes on. */
function traceFailure(io: CliIo): (detail: string) => void {
  return (detail) => io.stderr(`dw  ${oneLine(t('telemetry.exportFailed', { detail }))}\n`);
}

function commandError(io: CliIo, message: string, command?: Command): number {
  const usage = command ? `dw ${command} --help` : 'dw --help';
  io.stderr(`dw  ${oneLine(message)}\n    ${t('cli.helpLabel')}  ${usage}\n`);
  return 2;
}

async function openStudio(io: CliIo, cwd: string, color: boolean, mouse: boolean, signal?: AbortSignal): Promise<number> {
  const terminal = io.terminal;
  if (!terminal?.studio) return commandError(io, t('cli.openStudio'), 'studio');
  try {
    return await terminal.studio({ cwd, color: terminal.color && color, mouse, locale: currentLocale() }, signal);
  } catch (error) {
    const info = errorInfo(error);
    const failure = error instanceof WorkflowError ? error : invalidArgs(info.message, 'cli.parse', { detail: info.message });
    io.stderr(`dw  ${oneLine(displayMessage(failure))}\n`);
    return 1;
  }
}

function outputFormat(values: Values, interactive: boolean): OutputFormat {
  const requested = values.format;
  if (requested !== undefined && requested !== 'human' && requested !== 'json' && requested !== 'ndjson') {
    throw new WorkflowError('INVALID_ARGS', '--format accepte human, json ou ndjson.', { messageKey: 'cli.invalidFormat' });
  }
  if ((values.events && (values.json || (requested !== undefined && requested !== 'ndjson')))
    || (values.json && requested !== undefined && requested !== 'json')) {
    throw new WorkflowError('INVALID_ARGS', 'Choisis un seul mode de sortie avec --format, --json ou --events.', { messageKey: 'cli.ambiguousFormat' });
  }
  return requested ?? (values.events ? 'ndjson' : values.json || !interactive ? 'json' : 'human');
}

async function executeModels(
  values: Values,
  { io, paint, format }: { io: CliIo; paint: Paint; format: 'human' | 'json' },
  profileEnvironment: ProfileEnvironment | undefined,
  signal?: AbortSignal,
): Promise<number> {
  try {
    const [executor] = values.executor ?? [];
    if (values.executor?.length !== 1 || (executor !== 'claude-code' && executor !== 'codex' && executor !== 'opencode')) {
      throw new WorkflowError('INVALID_ARGUMENT', 'Choisis un seul harnais parmi claude-code, codex et opencode avec --executor.', { messageKey: 'cli.modelsExecutor' });
    }
    const timeoutMs = positiveInteger(values['timeout-ms'], '--timeout-ms') ?? 15_000;
    if (timeoutMs > 2_147_483_647) throw new WorkflowError('INVALID_ARGUMENT', '--timeout-ms dépasse le délai pris en charge.', { messageKey: 'cli.timeoutTooLarge' });
    const deadline = AbortSignal.timeout(timeoutMs);
    const models = await discoverModels(executor, profileConfiguration(profileEnvironment),
      signal === undefined ? deadline : AbortSignal.any([signal, deadline]), currentLocale());
    if (format === 'json') {
      await io.stdout(`${JSON.stringify({ version: 1, executor, models }, null, 2)}\n`);
    } else {
      const lines = models.map((model) => `  ${paint(model.id, 'accent')}${model.name === undefined ? '' : `  ${model.name}`}`);
      await io.stdout(`\n${heading(paint, t('cli.modelsTitle', { executor }))}\n${lines.length === 0 ? `  ${t('cli.noModels')}` : lines.join('\n')}\n`);
    }
    return 0;
  } catch (error) {
    const failure = describeFailure(error).error ?? localizeDescriptor(errorInfo(error));
    await io.stdout(format === 'human' ? `\n${errorBlock(failure, paint)}\n`
      : `${JSON.stringify({ version: 1, error: failure }, null, 2)}\n`);
    const reason: unknown = signal?.reason;
    return reason === 130 || reason === 143 ? reason : 1;
  }
}

async function executeBuilder(
  values: Values,
  { io, paint, format }: { io: CliIo; paint: Paint; format: OutputFormat },
  profileEnvironment: ProfileEnvironment | undefined,
  signal?: AbortSignal,
): Promise<number> {
  // Lines leave in order. A reader that went away stops the model call too.
  const stream = new AbortController();
  let lines = Promise.resolve();
  const emit = (type: string, fields: object = {}) => {
    lines = lines.then(async () => { await io.stdout(`${JSON.stringify({ version: 1, type: `builder.${type}`, ...fields })}\n`); })
      .catch((error: unknown) => stream.abort(error));
  };
  let tracer: Tracer | undefined;
  try {
    if (!values.request) throw new WorkflowError('INVALID_ARGUMENT', 'Fournis la conversation avec --request <json|@fichier>.', { messageKey: 'cli.builderRequest' });
    const [id] = values.executor ?? [];
    if (!id || values.executor?.length !== 1) throw new WorkflowError('INVALID_ARGUMENT', 'Choisis un harnais avec --executor <id>.', { messageKey: 'cli.builderExecutor' });
    const requestedModel = values.model?.trim();
    if (values.model !== undefined && !requestedModel) {
      throw new WorkflowError('INVALID_ARGUMENT', 'Indique un identifiant de modèle avec --model <id>, ou retire l’option.', { messageKey: 'cli.builderModel' });
    }
    const policy = values.permissions === undefined ? undefined
      : validatePermissionsConfig(await readJson(values.permissions, '--permissions'));
    const model = createAuthorizer(policy).authorize(id, requestedModel);
    const request = validateBuilderRequest(await readJson(values.request, '--request'), currentLocale());
    const budget = positiveInteger(values.budget, '--budget');
    const timeoutMs = positiveInteger(values['timeout-ms'], '--timeout-ms');
    const cwd = values.cwd;
    if (cwd !== undefined && !(await stat(cwd).catch(() => undefined))?.isDirectory()) {
      throw new WorkflowError('INVALID_ARGUMENT', '--cwd doit désigner un dossier existant.', { messageKey: 'cli.builderCwd' });
    }
    const executor = id === 'fake' ? createSimulatedBuilder(request, currentLocale())
      : createBuiltinExecutor(id, profileConfiguration(profileEnvironment), { builder: true, ...(cwd === undefined ? {} : { readTools: PROJECT_TOOLS }) });
    if (format === 'ndjson') emit('start');
    tracer = id === 'fake' ? undefined : tracerFromEnvironment(process.env, BUILDER_PROJECT, traceFailure(io));
    const sessionId = process.env[TRACES_SESSION_ENV]?.trim();
    const reply = await buildWorkflowTurn(request, executor, {
      ...(tracer === undefined ? {} : { trace: { tracer, ...(sessionId ? { sessionId } : {}) } }),
      ...(model === undefined ? {} : { model }),
      ...(budget === undefined ? {} : { budget }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(cwd === undefined ? {} : { cwd }),
      locale: currentLocale(),
      signal: signal === undefined ? stream.signal : AbortSignal.any([signal, stream.signal]),
      ...(format === 'ndjson' ? { onProgress: ({ type, ...fields }) => emit(type, fields) } : {}),
    });
    if (format === 'ndjson') {
      emit('result', reply);
      await lines;
    } else if (format === 'json') await io.stdout(`${JSON.stringify(reply, null, 2)}\n`);
    else {
      const lines = [terminalText(reply.message)];
      for (const question of reply.questions ?? []) {
        lines.push('', terminalText(question.prompt), ...question.choices.map((choice) => `  • ${oneLine(choice)}`));
      }
      for (const issue of reply.issues ?? []) {
        const line = issue.line === undefined ? '' : `${t('cli.line', { line: issue.line })} · `;
        lines.push(`  ${line}${oneLine(displayMessage(issue))}`);
      }
      const warnings: readonly (string | Diagnostic)[] = reply.warningDetails ?? reply.warnings ?? [];
      for (const warning of warnings) lines.push(`  ${oneLine(typeof warning === 'string' ? warning : displayMessage(warning))}`);
      if (reply.script !== undefined) lines.push('', terminalText(reply.script.trimEnd()));
      await io.stdout(`${lines.join('\n')}\n`);
    }
    return 0;
  } catch (error) {
    const failure = describeFailure(error).error ?? localizeDescriptor(errorInfo(error));
    if (format === 'ndjson') {
      emit('result', { error: failure });
      await lines;
    } else {
      await io.stdout(format === 'human' ? `\n${errorBlock(failure, paint)}\n`
        : `${JSON.stringify({ version: 1, error: failure }, null, 2)}\n`);
    }
    const reason: unknown = signal?.reason;
    return reason === 130 || reason === 143 ? reason : 1;
  } finally {
    await tracer?.close();
  }
}

async function auxiliary(
  command: 'init' | 'check' | 'graph' | 'runs' | 'inspect',
  argument: string | undefined,
  values: Values,
  { io, paint, format }: { io: CliIo; paint: Paint; format: 'human' | 'json' },
): Promise<number> {
  const locale = currentLocale();
  const send = (value: object, rendered: () => string) => io.stdout(format === 'human'
    ? rendered()
    : `${JSON.stringify(value, null, 2)}\n`);
  const journalDir = values['journal-dir'] ?? DEFAULT_JOURNAL;
  try {
    if (journalDir === '') throw invalidArgs('--journal-dir doit désigner un dossier.', 'cli.journalDirectory');
    switch (command) {
      case 'init': {
        const path = argument ?? 'workflow.js';
        await writeStarter(path, locale);
        const commandPath = terminalText(shellArg(path.startsWith('-') ? `./${path}` : path));
        await send({ path }, () => [
          '',
          heading(paint, t('cli.created', {}, locale)),
          `  ${oneLine(path)}`,
          '',
          `  ${t('cli.checkCommand', {}, locale)}  ${paint(`dw check ${commandPath}`, 'accent')}`,
          `  ${t('cli.simulateCommand', {}, locale)}   ${paint(`dw run ${commandPath} --simulate`, 'accent')}`,
          '',
        ].join('\n'));
        break;
      }
      case 'check': {
        const path = argument!;
        const meta = await checkScript(path, locale);
        await send({ path, meta }, () => [
          '',
          `${paint('✓', 'success')}  ${heading(paint, t('cli.validScript', {}, locale))}`,
          `   ${oneLine(meta.name)}  ·  ${oneLine(path)}`,
          `   ${oneLine(meta.description)}`,
          ...(meta.phases ?? []).map((phase) => `   · ${oneLine(phase.title)}`),
          '',
        ].join('\n'));
        break;
      }
      case 'runs': {
        const limit = positiveInteger(values.limit, '--limit') ?? 15;
        const entries = (await listWorkflowRuns(journalDir, limit, locale)).map((entry) => 'failure' in entry && entry.failure
          ? { ...entry, failure: localizeDescriptor(entry.failure, locale, entry.failure.origin ?? 'runtime') }
          : entry);
        await send({ version: 1, runs: entries }, () => renderHistory(entries, journalDir, paint, locale));
        break;
      }
      case 'graph': {
        const graph = await describeWorkflowGraph(argument!, { knownExecutors: BUILTIN_EXECUTOR_IDS, locale });
        await send(graph, () => `${JSON.stringify(graph, null, 2)}\n`);
        break;
      }
      case 'inspect': {
        const snapshot = await inspectWorkflowRun({ runId: argument!, journalDir, includeResults: values.results === true, locale });
        await send(snapshot, () => renderInspection(snapshot, paint, locale));
        break;
      }
    }
    return 0;
  } catch (error) {
    const payload = describeFailure(error);
    if (command === 'init' && errorInfo(error).code === 'EEXIST') {
      const path = argument ?? 'workflow.js';
      payload.error = localizeDescriptor({
        code: 'EEXIST',
        message: `Le fichier ${path} existe déjà. Choisis un autre nom.`,
        messageKey: 'cli.fileExists',
        params: { path },
      }, locale, 'runtime');
    }
    await send(payload, () => `\n${errorBlock(payload.error ?? localizeDescriptor(errorInfo(error), locale), paint, locale)}\n`);
    return 1;
  }
}

function parse(argv: string[]) {
  return parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      request: { type: 'string' },
      args: { type: 'string' },
      executor: { type: 'string', multiple: true },
      simulate: { type: 'boolean' },
      model: { type: 'string' },
      permissions: { type: 'string' },
      events: { type: 'boolean' },
      format: { type: 'string' },
      json: { type: 'boolean' },
      'no-color': { type: 'boolean' },
      lang: { type: 'string' },
      'no-mouse': { type: 'boolean' },
      results: { type: 'boolean' },
      limit: { type: 'string' },
      budget: { type: 'string' },
      concurrency: { type: 'string' },
      cwd: { type: 'string' },
      'timeout-ms': { type: 'string' },
      'stall-ms': { type: 'string' },
      'fail-on-agent-error': { type: 'boolean' },
      'journal-dir': { type: 'string' },
      'no-journal': { type: 'boolean' },
      resume: { type: 'string' },
      'resume-context': { type: 'string' },
      'acknowledge-unconfirmed': { type: 'boolean' },
      'trust-read-only': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
}

async function readOptions(values: ReturnType<typeof parse>['values']) {
  const budget = positiveInteger(values.budget, '--budget');
  const concurrency = positiveInteger(values.concurrency, '--concurrency');
  const timeoutMs = positiveInteger(values['timeout-ms'], '--timeout-ms');
  const stallMs = positiveInteger(values['stall-ms'], '--stall-ms');
  const cwd = values.cwd;
  if (cwd !== undefined) {
    const directory = cwd === '' ? undefined : await stat(cwd).catch(() => undefined);
    if (!directory?.isDirectory()) throw invalidArgs('--cwd must name an existing directory', 'cli.cwdMissing');
  }
  const acknowledgeUnconfirmed = values['acknowledge-unconfirmed'];
  const resumeContext = values['resume-context'];
  if (acknowledgeUnconfirmed && values.resume === undefined) throw invalidArgs('--acknowledge-unconfirmed needs --resume', 'cli.acknowledgeNeedsResume');
  const trustReadOnly = values['trust-read-only'];
  if (trustReadOnly && values.resume === undefined) throw invalidArgs('--trust-read-only needs --resume', 'cli.trustNeedsResume');

  const args = values.args === undefined ? undefined : await readJson(values.args, '--args');
  let permissionsConfig: PermissionsConfig | undefined;
  if (values.permissions !== undefined) {
    permissionsConfig = validatePermissionsConfig(await readJson(values.permissions, '--permissions'));
  }
  if (values.model !== undefined) {
    if (values.permissions !== undefined) throw invalidArgs('--model et --permissions sont incompatibles.', 'cli.modelPermissionsConflict');
    const executor = values.executor?.[0];
    if (!executor || executor === 'fake' || values.executor?.length !== 1) {
      throw invalidArgs('--model nécessite un seul harnais réel choisi avec --executor.', 'cli.modelNeedsExecutor');
    }
    const model = values.model.trim();
    if (!model) throw invalidArgs('--model doit contenir un identifiant de modèle.', 'cli.modelEmpty');
    permissionsConfig = validatePermissionsConfig({ executors: { [executor]: { enabled: true, models: [model], defaultModel: model } } });
  }
  return {
    args,
    ...(permissionsConfig === undefined ? {} : { permissionsConfig }),
    ...(budget === undefined ? {} : { budget }),
    ...(concurrency === undefined ? {} : { concurrency }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(stallMs === undefined ? {} : { stallMs }),
    ...(acknowledgeUnconfirmed === undefined ? {} : { acknowledgeUnconfirmed }),
    ...(trustReadOnly === undefined ? {} : { trustReadOnly }),
    ...(resumeContext === undefined ? {} : { resumeContext }),
  };
}

function positiveInteger(value: string | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < 1) {
    throw invalidArgs(`${flag} must be a positive integer`, 'cli.positiveInteger', { flag });
  }
  return parsed;
}

/** JSON options accept inline JSON or @path to a JSON file. */
async function readJson(value: string, flag: string): Promise<unknown> {
  const text = value.startsWith('@') ? await readFile(value.slice(1), 'utf8') : value;
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    const detail = errorInfo(error).message;
    throw invalidArgs(`${flag} is not valid JSON: ${detail}`, 'cli.invalidJson', { flag, detail });
  }
}

function invalidArgs(message: string, messageKey: string, params: MessageParams = {}): WorkflowError {
  return new WorkflowError('INVALID_ARGS', message, { messageKey, params });
}

function describeFailure(error: unknown): RunPayload {
  if (error instanceof ScriptLoadError) {
    return { error: { ...failureDescriptor(error), issues: error.issues } };
  }
  if (error instanceof RunFailedError) {
    return {
      runId: error.runId,
      executionId: error.executionId,
      ...(error.simulated === undefined ? {} : { simulated: error.simulated }),
      status: error.status,
      error: {
        ...failureDescriptor(error),
        ...(error.scriptStack ? { stack: error.scriptStack } : {}),
        ...(error.scriptIssue ? { issues: [error.scriptIssue] } : {}),
      },
      usage: error.usage,
      logs: error.logs,
      agents: error.agents,
      issues: error.issues,
      racyScopes: error.racyScopes,
    };
  }
  return { error: failureDescriptor(error) };
}

function failureDescriptor(error: unknown): Diagnostic {
  const info = errorInfo(error);
  return localizeDescriptor(info, currentLocale(), info.origin ?? 'runtime');
}

function profileConfiguration(environment?: ProfileEnvironment) {
  return readHarnessConfiguration(typeof environment === 'function' ? environment(true) : environment);
}

function defaultIo(profileEnvironment?: ProfileEnvironment): CliIo {
  const isTty = process.stdout.isTTY === true;
  const smartTerminal = process.env['TERM'] !== 'dumb';
  const color = smartTerminal && process.env['NO_COLOR'] === undefined;
  const columns = isTty && process.stderr.isTTY && smartTerminal && !process.env['CI']
    ? () => process.stderr.columns || 80 : undefined;
  const choose = isTty && process.stdin.isTTY
    ? (signal?: AbortSignal) => chooseCommand(process.stdin, process.stdout, signal, color) : undefined;
  const studio = choose && smartTerminal
    ? async (settings: { cwd: string; color: boolean; mouse: boolean; locale: Language }, signal?: AbortSignal) => {
      const environment = typeof profileEnvironment === 'function' ? profileEnvironment(true) : profileEnvironment;
      return (await import('./cli/studio/index.js')).startStudio({
        ...settings, input: process.stdin, output: process.stdout,
        execute: (argv, io, runSignal) => main(argv, io, runSignal, environment),
        ...(signal === undefined ? {} : { signal }),
      });
    } : undefined;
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
  const profileEnvironment = (needed: boolean) => {
    const raw = needed ? process.env[HARNESS_CONFIG_ENV] : undefined;
    // Keep the raw profile out of subprocess environments.
    delete process.env[HARNESS_CONFIG_ENV];
    return raw;
  };
  // The stream can also emit an error after notifying the write callback.
  process.stdout.on('error', () => {});
  // A script promise nobody handles must not crash the CLI.
  process.on('unhandledRejection', (reason) => {
    process.stderr.write(`${t('cli.unhandledRejection', { message: oneLine(displayMessage(errorInfo(reason))) })}\n`);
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
  main(process.argv.slice(2), defaultIo(profileEnvironment), controller.signal, profileEnvironment).then(
    (code) => {
      process.exitCode = signalExitCode ?? code;
    },
    (error: unknown) => {
      process.stderr.write(`dw: ${oneLine(displayMessage(errorInfo(error)))}\n`);
      process.exitCode = signalExitCode ?? 1;
    },
  ).finally(() => {
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', terminate);
  });
}
