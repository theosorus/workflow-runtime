import { currentLocale, t, type Language, type MessageKey } from '../i18n.js';
import { heading, type Paint } from './terminal.js';

const commands = {
  studio: ['dw studio [{directory}]', 'help.command.studio'],
  demo: ['dw demo', 'help.command.demo'],
  init: ['dw init [{file}]', 'help.command.init'],
  check: ['dw check <{file}>', 'help.command.check'],
  graph: ['dw graph <{file}>', 'help.command.graph'],
  builder: ['dw builder --request <json|@{file}> --executor <id>', 'help.command.builder'],
  models: ['dw models --executor <id>', 'help.command.models'],
  run: ['dw run <{file}>', 'help.command.run'],
  runs: ['dw runs', 'help.command.runs'],
  inspect: ['dw inspect <runId>', 'help.command.inspect'],
  resume: ['dw resume <runId> <{file}>', 'help.command.resume'],
} as const satisfies Record<string, readonly [string, MessageKey]>;

export type Command = keyof typeof commands;
type Option = readonly [string, MessageKey];

export function commandUsage(command: Command, locale: Language = currentLocale()): string {
  return commands[command][0]
    .replaceAll('{directory}', t('help.meta.directory', {}, locale))
    .replaceAll('{file}', t('help.meta.file', {}, locale));
}

export function isCommand(value: string | undefined): value is Command {
  return value !== undefined && Object.hasOwn(commands, value);
}

const runOptions: readonly Option[] = [
  ['--simulate', 'help.option.simulate'],
  ['--executor <id>', 'help.option.executor'],
  ['--model <id>', 'help.option.model'],
  ['--args <json|@{file}>', 'help.option.args'],
  ['--cwd <{directory}>', 'help.option.cwd'],
  ['--budget <{tokens}>', 'help.option.budget'],
  ['--concurrency <n>', 'help.option.concurrency'],
  ['--timeout-ms <ms>', 'help.option.timeout'],
  ['--stall-ms <ms>', 'help.option.stall'],
  ['--permissions <json|@{file}>', 'help.option.permissions'],
  ['--fail-on-agent-error', 'help.option.fail'],
];

const journalOption: Option = ['--journal-dir <{directory}>', 'help.option.journal'];
const resumeOptions: readonly Option[] = [
  ['--resume-context <id>', 'help.option.resumeContext'],
  ['--acknowledge-unconfirmed', 'help.option.acknowledge'],
  ['--trust-read-only', 'help.option.trust'],
];
const presentation: readonly Option[] = [
  ['--json', 'help.json'],
  ['--no-color', 'help.noColor'],
  ['--lang fr|en', 'help.lang'],
  ['-h, --help', 'help.help'],
];
const streaming: Option = ['--events', 'help.events'];

export function commandHelp(paint: Paint, command?: Command, locale: Language = currentLocale()): string {
  if (command === undefined) {
    const rows = Object.entries(commands).map(([name, [, key]]) => [commandUsage(name as Command, locale), key] as Option);
    return [
      '',
      `${paint('DW', 'accent')}  ${paint('Dynamic Workflow', 'heading')}`,
      t('help.tagline', {}, locale),
      '',
      heading(paint, t('help.commands', {}, locale)),
      optionRows(paint, rows, locale),
      '',
      heading(paint, t('help.firstRun', {}, locale)),
      `  ${paint('dw demo', 'accent')}   ${t('help.demo', {}, locale)}`,
      `  ${paint('dw', 'accent')}        ${t('help.studio', {}, locale)}`,
      '',
      t('help.more', {}, locale),
    ].join('\n') + '\n';
  }
  const [, description] = commands[command];
  const lines = ['', heading(paint, commandUsage(command, locale)), t(description, {}, locale), ''];
  if (command === 'studio') {
    lines.push(t('help.studioControls', {}, locale), '',
      optionRows(paint, [
        ['--no-mouse', 'help.keyboardOnly'],
        ['--no-color', 'help.noColor'],
        ['--lang fr|en', 'help.lang'],
        ['-h, --help', 'help.thisHelp'],
      ], locale));
    return lines.join('\n') + '\n';
  }
  let options: readonly Option[] = [];
  const run = command === 'run' || command === 'resume';
  if (run) {
    const journalRun: readonly Option[] = command === 'run' ? [
      ['--no-journal', 'help.noJournal'],
      ['--resume <runId>', 'help.resume'],
    ] : [];
    lines.push(heading(paint, t('help.execution', {}, locale)), optionRows(paint, runOptions, locale), '', heading(paint, t('help.journal', {}, locale)));
    lines.push(optionRows(paint, [journalOption, ...journalRun, ...resumeOptions], locale), '');
  }
  if (command === 'inspect') options = [journalOption, ['--results', 'help.option.results']];
  if (command === 'builder') options = [
    ['--request <json|@{file}>', 'help.option.request'],
    ['--executor <id>', 'help.option.builderExecutor'],
    ['--model <id>', 'help.option.builderModel'],
    ['--permissions <json|@{file}>', 'help.option.builderPermissions'],
    ['--budget <{tokens}>', 'help.option.builderBudget'],
    ['--timeout-ms <ms>', 'help.option.builderTimeout'],
  ];
  if (command === 'models') options = [
    ['--executor <id>', 'help.option.modelsExecutor'],
    ['--timeout-ms <ms>', 'help.option.modelsTimeout'],
  ];
  if (command === 'runs') options = [journalOption, ['--limit <n>', 'help.option.limit']];
  if (options.length) lines.push(heading(paint, t('help.options', {}, locale)), optionRows(paint, options, locale), '');
  const streams = run || command === 'demo' || command === 'builder';
  const format: Option = [streams ? '--format human|json|ndjson' : '--format human|json', 'help.format'];
  const formats = [format, ...presentation, ...(streams && command !== 'builder' ? [streaming] : [])];
  lines.push(heading(paint, t('help.output', {}, locale)), optionRows(paint, formats, locale));
  if (command === 'run') {
    lines.push('', heading(paint, t('help.examples', {}, locale)),
      '  dw run workflow.js',
      '  dw run workflow.js --executor opencode --model opencode/big-pickle',
      '  dw run workflow.js --simulate --events');
  }
  if (command === 'resume') lines.push('', t('help.resumeSame', {}, locale), t('help.resumeSimulate', {}, locale));
  return lines.join('\n') + '\n';
}

function optionRows(paint: Paint, options: readonly Option[], locale: Language): string {
  const names = options.map(([name]) => localizeOptionName(name, locale));
  const width = Math.max(...names.map((name) => name.length)) + 3;
  return options.map(([, key], index) => `  ${paint((names[index] ?? '').padEnd(width), 'accent')}${t(key, {}, locale)}`).join('\n');
}

function localizeOptionName(name: string, locale: Language): string {
  return name
    .replaceAll('{directory}', t('help.meta.directory', {}, locale))
    .replaceAll('{file}', t('help.meta.file', {}, locale))
    .replaceAll('{tokens}', t('help.meta.tokens', {}, locale));
}
