import { writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { BUILTIN_EXECUTOR_IDS } from '../executor/configuration.js';
import { loadScriptFile } from '../script/load.js';
import type { WorkflowMeta } from '../script/meta.js';
import { palette } from './terminal.js';

const DEFAULT_SCRIPT = 'workflow.js';

export const demoSource = `export const meta = {
  name: 'checklist-projet',
  description: 'Vérifie que la documentation et les tests permettent de prendre en main un projet.',
  phases: [{ title: 'Relecture' }],
};

const focus = typeof args?.focus === 'string' && args.focus.trim()
  ? args.focus.trim()
  : 'La prise en main du projet par une nouvelle personne';

const dw = { permissions: { mode: 'read-only', tools: { allow: ['read', 'grep', 'glob'] } } };

phase('Relecture');
const [documentation, tests] = await parallel([
  () => agent(
    'Relis la documentation du projet. Note les étapes de démarrage présentes et une information manquante. Sujet : ' + focus,
    { label: 'Documentation', dw },
  ),
  () => agent(
    'Repère comment lancer les tests du projet. Donne la commande trouvée et un point à vérifier manuellement. Sujet : ' + focus,
    { label: 'Tests', dw },
  ),
]);

return { focus, documentation, tests };
`;

export async function writeStarter(path: string): Promise<void> {
  await writeFile(path, demoSource, { encoding: 'utf8', flag: 'wx' });
}

export async function checkScript(path: string): Promise<WorkflowMeta> {
  return (await loadScriptFile(path, { knownExecutors: BUILTIN_EXECUTOR_IDS })).meta;
}

const MENU = [
  ['1', 'Essayer la démo avec des agents factices'],
  ['2', 'Créer un script de départ'],
  ['3', 'Vérifier un script'],
  ['4', 'Exécuter un script'],
  ['5', 'Consulter l’historique des runs'],
  ['6', 'Afficher l’aide'],
  ['0', 'Quitter'],
] as const;

const EXECUTORS = ['fake', 'opencode', 'claude-code', 'codex'] as const;

/** Returns the arguments for a normal CLI command, or undefined when the menu closes. */
export async function chooseCommand(
  input: Readable & { isTTY?: boolean },
  output: Writable & { isTTY?: boolean },
  signal?: AbortSignal,
  color = false,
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
    output.write('1. Simulation (fake)\n2. OpenCode\n3. Claude Code\n4. Codex\n0. Quitter\n\n');
    while (true) {
      const answer = await read('Harnais [1] : ');
      if (answer === undefined || answer === '0') return undefined;
      if (answer === '') return EXECUTORS[0];
      const executor = EXECUTORS.find((name, index) => answer === name || answer === String(index + 1));
      if (executor !== undefined) return executor;
      output.write('Choisis un des quatre harnais proposés.\n');
    }
  }

  try {
    const paint = palette(color);
    output.write(`\n${paint('DW', 'accent')}  ${paint('Workflows locaux', 'heading')}\n\n`);
    output.write(MENU.map(([key, label]) => `  ${paint(key, 'accent')}. ${label}`).join('\n') + '\n\n');
    while (true) {
      const choice = await read('Choix [1] : ');
      switch (choice) {
        case undefined:
        case '0': return undefined;
        case '':
        case '1': return ['demo'];
        case '2':
        case '3':
        case '4': {
          const file = await read(`Script [${DEFAULT_SCRIPT}] : `);
          if (file === undefined) return undefined;
          const path = file.startsWith('-') ? `./${file}` : file || DEFAULT_SCRIPT;
          if (choice === '2') return ['init', path];
          if (choice === '3') return ['check', path];
          const executor = await chooseExecutor();
          if (executor === undefined) return undefined;
          const command = ['run', path, '--executor', executor];
          if (executor === 'fake') return command;
          const model = await read('Modèle [réglage du harnais] : ');
          if (model === undefined) return undefined;
          return model ? [...command, '--model', model] : command;
        }
        case '5': return ['runs'];
        case '6': return ['--help'];
        default: output.write('Choisis un numéro entre 0 et 6.\n');
      }
    }
  } finally {
    signal?.removeEventListener('abort', cancel);
    rl.removeListener('SIGINT', cancel);
    rl.close();
  }
}
