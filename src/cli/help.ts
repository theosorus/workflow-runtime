import { heading, type Paint } from './terminal.js';

const commands = {
  studio: ['dw studio [dossier]', 'Ouvrir l’application plein écran à la souris et au clavier'],
  demo: ['dw demo', 'Explorer un workflow simulé de bout en bout'],
  init: ['dw init [script]', 'Créer un premier script, par défaut workflow.js'],
  check: ['dw check <script>', 'Vérifier le script et lire ses métadonnées'],
  graph: ['dw graph <script>', 'Lire la structure statique du script sans l’exécuter'],
  builder: ['dw builder --request <json|@fichier> --executor <id>', 'Discuter avec le builder et proposer un workflow'],
  models: ['dw models --executor <id>', 'Lister les modèles disponibles sans démarrer d’agent'],
  run: ['dw run <script>', 'Lancer et suivre un workflow'],
  runs: ['dw runs', 'Retrouver ses exécutions journalisées'],
  inspect: ['dw inspect <runId>', 'Consulter les générations, agents et résultats'],
  resume: ['dw resume <runId> <script>', 'Relancer un run avec son journal'],
} as const;

export type Command = keyof typeof commands;

export function commandUsage(command: Command): string {
  return commands[command][0];
}

export function isCommand(value: string | undefined): value is Command {
  return value !== undefined && Object.hasOwn(commands, value);
}

const runOptions = [
  ['--simulate', 'Exécuter les étapes avec le simulateur local, profils, outils et worktrees désactivés.'],
  ['--executor <id>', 'fake, opencode, claude-code ou codex. Défaut fake. Si répété, le premier est le défaut.'],
  ['--model <id>', 'Modèle unique autorisé et choisi par défaut pour un harnais réel explicite.'],
  ['--args <json|@fichier>', 'Données JSON mises à disposition du script.'],
  ['--cwd <dossier>', 'Dossier de travail des agents.'],
  ['--budget <jetons>', 'Seuil de sortie qui bloque le lancement de nouvelles tentatives.'],
  ['--concurrency <n>', 'Nombre maximal d’agents actifs en parallèle.'],
  ['--timeout-ms <ms>', 'Délai maximal d’exécution du workflow. Aucun par défaut.'],
  ['--stall-ms <ms>', 'Silence d’un agent avant de relancer sa tentative, 20 minutes par défaut.'],
  ['--permissions <json|@fichier>', 'Politique des harnais et des modèles. Alternative à --model.'],
  ['--fail-on-agent-error', 'Code de sortie 1 en cas d’erreur d’agent ou de branche, résultat partiel conservé.'],
];

const journalOption = ['--journal-dir <dossier>', 'Emplacement du journal. La vue terminal utilise .dw/runs par défaut.'] as const;
const resumeOptions = [
  ['--resume-context <id>', 'Révision non secrète des entrées ou de la configuration du harnais.'],
  ['--acknowledge-unconfirmed', 'Acquitter un arrêt incertain après avoir inspecté ses effets.'],
  ['--trust-read-only', 'Garder les réponses des agents en lecture seule, même si le harnais ne la garantit pas.'],
];
const presentation = [
  ['--json', 'Raccourci pour --format json.'],
  ['--no-color', 'Retirer les couleurs.'],
  ['-h, --help', 'Afficher l’aide de la commande.'],
];
const streaming = ['--events', 'Événements NDJSON versionnés, terminés par run.result. Alias de --format ndjson.'] as const;

export function commandHelp(paint: Paint, command?: Command): string {
  if (command === undefined) {
    return [
      '',
      `${paint('DW', 'accent')}  ${paint('Dynamic Workflow', 'heading')}`,
      'Orchestre et suis des workflows d’agents depuis le terminal.',
      '',
      heading(paint, 'Commandes'),
      optionRows(paint, Object.values(commands)),
      '',
      heading(paint, 'Premier lancement'),
      `  ${paint('dw demo', 'accent')}   Essaie le parcours sans fournisseur de modèle.`,
      `  ${paint('dw', 'accent')}        Ouvre le Studio dans un terminal interactif.`,
      '',
      'Utilise dw <commande> --help pour les options.',
    ].join('\n') + '\n';
  }
  const [usage, description] = commands[command];
  const lines = ['', heading(paint, usage), description, ''];
  if (command === 'studio') {
    lines.push('Clique sur les onglets et les actions. Utilise Tab et Entrée au clavier.', '',
      optionRows(paint, [
        ['--no-mouse', 'Utiliser uniquement le clavier.'],
        ['--no-color', 'Retirer les couleurs.'],
        ['-h, --help', 'Afficher cette aide.'],
      ]));
    return lines.join('\n') + '\n';
  }
  let options: readonly (readonly string[])[] = [];
  const run = command === 'run' || command === 'resume';
  if (run) {
    const journalRun = command === 'run' ? [
      ['--no-journal', 'Exécuter sans écrire de journal.'],
      ['--resume <runId>', 'Reprendre un run. Utilise le même script et les mêmes options.'],
    ] : [];
    lines.push(heading(paint, 'Exécution'), optionRows(paint, runOptions), '', heading(paint, 'Journal'));
    lines.push(optionRows(paint, [journalOption, ...journalRun, ...resumeOptions]), '');
  }
  if (command === 'inspect') options = [journalOption, ['--results', 'Afficher aussi les valeurs journalisées des agents.']];
  if (command === 'builder') options = [
    ['--request <json|@fichier>', 'Conversation, script courant et préférences de création.'],
    ['--executor <id>', 'Un harnais parmi claude-code, codex, opencode et fake.'],
    ['--model <id>', 'Modèle du builder. Sans cette option, le harnais utilise son modèle par défaut.'],
    ['--permissions <json|@fichier>', 'Politique d’autorisation des harnais et des modèles.'],
    ['--budget <jetons>', 'Seuil de jetons de sortie pour les nouvelles tentatives.'],
    ['--timeout-ms <ms>', 'Délai maximal pour un tour.'],
  ];
  if (command === 'models') options = [
    ['--executor <id>', 'Un harnais parmi claude-code, codex et opencode.'],
    ['--timeout-ms <ms>', 'Délai maximal de la recherche, 15 000 ms par défaut.'],
  ];
  if (command === 'runs') options = [journalOption, ['--limit <n>', 'Nombre maximal de runs récents. 15 par défaut.']];
  if (options.length) lines.push(heading(paint, 'Options'), optionRows(paint, options), '');
  const streams = run || command === 'demo' || command === 'builder';
  const format = [streams ? '--format human|json|ndjson' : '--format human|json',
    'Vue terminal ou sortie machine. JSON par défaut quand stdout est redirigé.'];
  const formats = [format, ...presentation, ...(streams && command !== 'builder' ? [streaming] : [])];
  lines.push(heading(paint, 'Sortie'), optionRows(paint, formats));
  if (command === 'run') {
    lines.push('', heading(paint, 'Exemples'),
      '  dw run workflow.js',
      '  dw run workflow.js --executor opencode --model opencode/big-pickle',
      '  dw run workflow.js --simulate --events');
  }
  if (command === 'resume') lines.push('', 'Réutilise le même harnais, les mêmes arguments et le même dossier de travail.',
    'Pour reprendre une simulation, ajoute --simulate.');
  return lines.join('\n') + '\n';
}

function optionRows(paint: Paint, options: readonly (readonly string[])[]): string {
  const width = Math.max(...options.map(([name = '']) => name.length)) + 3;
  return options.map(([name = '', description = '']) => `  ${paint(name.padEnd(width), 'accent')}${description}`).join('\n');
}
