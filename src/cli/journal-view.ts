import type { RunInspection } from '../journal/inspect.js';
import type { JournalFailure } from '../journal/types.js';
import type { WorkflowRunHistoryEntry } from './history.js';
import { clip, count, heading, indent, oneLine, shellArg, terminalText, textBlock, type Paint, type Tone } from './terminal.js';

const date = new Intl.DateTimeFormat('fr-FR', { dateStyle: 'short', timeStyle: 'short' });

const statuses = {
  completed: ['✓', 'Terminé', 'success'],
  failed: ['×', 'Échec', 'error'],
  aborted: ['–', 'Interrompu', 'warning'],
  incomplete: ['·', 'Sans clôture', 'warning'],
  unconfirmed: ['!', 'Arrêt incertain', 'warning'],
  corrupt: ['×', 'Journal illisible', 'error'],
  unreadable: ['×', 'Lecture impossible', 'error'],
} as const satisfies Record<WorkflowRunHistoryEntry['status'], readonly [string, string, Tone]>;

export function renderHistory(entries: WorkflowRunHistoryEntry[], journalDir: string, paint: Paint): string {
  const lines = ['', heading(paint, 'Exécutions récentes'), `  ${paint(oneLine(journalDir), 'subtle')}`, ''];
  if (!entries.length) {
    lines.push('  Aucun journal disponible.', '  Lance dw run <script> depuis le terminal pour enregistrer un run.');
    return lines.join('\n') + '\n';
  }
  for (const entry of entries) {
    const [icon, status, tone] = statuses[entry.status];
    const workflow = 'workflow' in entry && entry.workflow ? `  ${paint(clip(oneLine(entry.workflow), 58), 'heading')}` : '';
    lines.push(`  ${paint(icon, tone)}  ${paint(oneLine(entry.runId), 'accent')}${workflow}`);
    const journal = 'started' in entry
      ? `  ·  ${count(entry.started)} lancé(s)  ·  ${count(entry.reused)} repris` : '';
    const mode = 'simulated' in entry && entry.simulated ? '  ·  Simulation' : '';
    lines.push(`     ${status}${mode}  ·  ${date.format(entry.updatedAt)}${journal}`);
    if ('failure' in entry && entry.failure) lines.push(`     ${failureLine(entry.failure)}`);
    if ('unfinishedWriters' in entry && entry.unfinishedWriters > 0) {
      lines.push(`     ${count(entry.unfinishedWriters)} écriture(s) sans résultat durable`);
    }
    if ('incompleteTail' in entry && entry.incompleteTail) lines.push('     Ligne finale incomplète');
    if ('error' in entry) lines.push(`     ${clip(oneLine(entry.error), 140)}`);
  }
  const dir = journalDir === '.dw/runs' ? '' : ` --journal-dir ${shellArg(journalDir)}`;
  const first = entries.find((entry) => !('error' in entry));
  if (first) {
    const id = shellArg(first.runId);
    const command = first.runId.startsWith('-') ? `dw inspect${dir} -- ${id}` : `dw inspect ${id}${dir}`;
    lines.push('', `  Ouvrir  ${paint(terminalText(command), 'accent')}`);
  }
  return lines.join('\n') + '\n';
}

function failureLine({ line, message }: JournalFailure): string {
  return clip(`${line === undefined ? '' : `Ligne ${line} · `}${oneLine(message)}`, 140);
}

export function renderInspection(snapshot: RunInspection, paint: Paint): string {
  const lines = ['', heading(paint, `Run ${oneLine(snapshot.runId)}`)];
  if (snapshot.incompleteTail) lines.push(`  ${paint('!', 'warning')} La dernière ligne du journal est incomplète.`);
  lines.push('', heading(paint, 'Générations'));
  if (!snapshot.generations.length) lines.push('  Aucune génération lisible.');
  for (const generation of snapshot.generations) {
    const [icon, status, tone] = statuses[generation.unconfirmed ? 'unconfirmed' : generation.status ?? 'incomplete'];
    const metrics = `${count(generation.started)} lancé(s)  ·  ${count(generation.reused)} repris`;
    const mode = generation.simulated ? '  ·  Simulation' : '';
    lines.push(`  ${paint(icon, tone)}  #${generation.generation}  ${oneLine(generation.workflow)}  ·  ${status}${mode}  ·  ${metrics}`);
    if (generation.executionId) lines.push(`     ${paint(oneLine(generation.executionId), 'subtle')}`);
    if (generation.failure) lines.push(`     ${failureLine(generation.failure)}`);
    if (generation.discarded) lines.push(`     ${count(generation.discarded.entries)} entrée(s) écartée(s) après un changement de contexte.`);
  }
  lines.push('', heading(paint, 'Appels conservés'));
  if (!snapshot.replayEntries.length) lines.push('  Aucun appel enregistré.');
  for (const call of snapshot.replayEntries) {
    const [icon, status, tone] = call.status === 'ok' ? ['✓', 'Réussi', 'success'] as const
      : call.status === 'error' ? ['×', 'Erreur', 'error'] as const
      : call.status === 'skipped' ? ['–', 'Ignoré', 'subtle'] as const : ['!', 'Sans résultat', 'warning'] as const;
    const executor = call.requestedExecutor === undefined ? call.executor : `${call.executor} (${call.requestedExecutor})`;
    const info = [executor, call.slot, `#${call.generation}`, status];
    if (call.usage) info.push(`${count(call.usage.output)} jetons de sortie`);
    lines.push(`  ${paint(icon, tone)}  ${clip(oneLine(call.label), 80)}  ${paint(info.map(oneLine).join('  ·  '), 'subtle')}`);
    if (call.canWrite && call.status === 'unfinished') lines.push('     Écriture possible sans résultat durable.');
    if (call.harnessSession) lines.push(`     Session   ${oneLine(call.harnessSession)}`);
    if (call.worktreePath) lines.push(`     Worktree  ${oneLine(call.worktreePath)}`);
    if (call.error) lines.push(`     ${oneLine(call.error.message)}`);
    if (Object.hasOwn(call, 'value')) lines.push(indent(indent(textBlock(call.value))));
  }
  return lines.join('\n') + '\n';
}
