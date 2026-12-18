import { writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { BUILTIN_EXECUTOR_IDS } from '../executor/configuration.js';
import { currentLocale, t, type Language, type MessageKey } from '../i18n.js';
import { loadScriptFile } from '../script/load.js';
import type { WorkflowMeta } from '../script/meta.js';
import { palette } from './terminal.js';

const DEFAULT_SCRIPT = 'workflow.js';

export const demoSource = t('onboarding.demoSource', {}, 'fr');

export function demoSourceFor(locale: Language = currentLocale()): string {
  return t('onboarding.demoSource', {}, locale);
}

export async function writeStarter(path: string, locale: Language = currentLocale()): Promise<void> {
  await writeFile(path, demoSourceFor(locale), { encoding: 'utf8', flag: 'wx' });
}

export async function checkScript(path: string, locale: Language = currentLocale()): Promise<WorkflowMeta> {
  return (await loadScriptFile(path, { knownExecutors: BUILTIN_EXECUTOR_IDS, locale })).meta;
}

const MENU: readonly (readonly [string, MessageKey])[] = [
  ['1', 'onboarding.menu.demo'],
  ['2', 'onboarding.menu.init'],
  ['3', 'onboarding.menu.check'],
  ['4', 'onboarding.menu.run'],
  ['5', 'onboarding.menu.history'],
  ['6', 'onboarding.menu.help'],
  ['0', 'onboarding.menu.quit'],
];

const EXECUTORS = ['fake', 'opencode', 'claude-code', 'codex'] as const;

/** Returns the arguments for a normal CLI command, or undefined when the menu closes. */
export async function chooseCommand(
  input: Readable & { isTTY?: boolean },
  output: Writable & { isTTY?: boolean },
  signal?: AbortSignal,
  color = false,
  locale: Language = currentLocale(),
): Promise<string[] | undefined> {
  if (signal?.aborted) return undefined;
  const rl = createInterface({ input, output, terminal: input.isTTY === true && output.isTTY === true });
  const lines = rl[Symbol.asyncIterator]();
  let cancelled = false;
  const cancel = () => {
    cancelled = true;
    rl.close();
  };
  rl.once('SIGINT', cancel);
  signal?.addEventListener('abort', cancel, { once: true });

  async function read(prompt: string): Promise<string | undefined> {
    if (cancelled) return undefined;
    rl.setPrompt(prompt);
    rl.prompt();
    const { done, value } = await lines.next();
    return cancelled || done ? undefined : value.trim();
  }

  async function chooseExecutor(): Promise<(typeof EXECUTORS)[number] | undefined> {
    output.write(t('onboarding.executorTitle', {}, locale) + '\n');
    while (true) {
      const answer = await read(t('onboarding.executorPrompt', {}, locale));
      if (answer === undefined || answer === '0') return undefined;
      if (answer === '') return EXECUTORS[0];
      const executor = EXECUTORS.find((name, index) => answer === name || answer === String(index + 1));
      if (executor !== undefined) return executor;
      output.write(t('onboarding.executorInvalid', {}, locale) + '\n');
    }
  }

  try {
    const paint = palette(color);
    output.write(`\n${paint('DW', 'accent')}  ${paint(t('onboarding.demoTitle', {}, locale), 'heading')}\n\n`);
    output.write(MENU.map(([key, label]) => `  ${paint(key, 'accent')}. ${t(label, {}, locale)}`).join('\n') + '\n\n');
    while (true) {
      const choice = await read(t('onboarding.choice', {}, locale));
      switch (choice) {
        case undefined:
        case '0': return undefined;
        case '':
        case '1': return ['demo'];
        case '2':
        case '3':
        case '4': {
          const file = await read(t('onboarding.scriptPrompt', { path: DEFAULT_SCRIPT }, locale));
          if (file === undefined) return undefined;
          const path = file.startsWith('-') ? `./${file}` : file || DEFAULT_SCRIPT;
          if (choice === '2') return ['init', path];
          if (choice === '3') return ['check', path];
          const executor = await chooseExecutor();
          if (executor === undefined) return undefined;
          const command = ['run', path, '--executor', executor];
          if (executor === 'fake') return command;
          const model = await read(t('onboarding.modelPrompt', {}, locale));
          if (model === undefined) return undefined;
          return model ? [...command, '--model', model] : command;
        }
        case '5': return ['runs'];
        case '6': return ['--help'];
        default: output.write(t('onboarding.invalidChoice', {}, locale) + '\n');
      }
    }
  } finally {
    signal?.removeEventListener('abort', cancel);
    rl.removeListener('SIGINT', cancel);
    rl.close();
  }
}
