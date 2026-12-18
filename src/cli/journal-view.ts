import { currentLocale, displayMessage, plural, t, type Language, type MessageKey } from '../i18n.js';
import type { RunInspection } from '../journal/inspect.js';
import type { JournalFailure } from '../journal/types.js';
import type { WorkflowRunHistoryEntry } from './history.js';
import { clip, count, dateTime, heading, indent, oneLine, shellArg, terminalText, textBlock, type Paint, type Tone } from './terminal.js';

const statuses = {
  completed: ['✓', 'status.completed', 'success'],
  failed: ['×', 'status.failed', 'error'],
  aborted: ['–', 'status.aborted', 'warning'],
  incomplete: ['·', 'status.incomplete', 'warning'],
  unconfirmed: ['!', 'status.unconfirmed', 'warning'],
  corrupt: ['×', 'status.corrupt', 'error'],
  unreadable: ['×', 'status.unreadable', 'error'],
} as const satisfies Record<WorkflowRunHistoryEntry['status'], readonly [string, MessageKey, Tone]>;

export function renderHistory(entries: WorkflowRunHistoryEntry[], journalDir: string, paint: Paint, locale: Language = currentLocale()): string {
  const lines = ['', heading(paint, t('history.title', {}, locale)), `  ${paint(oneLine(journalDir), 'subtle')}`, ''];
  if (!entries.length) {
    lines.push(`  ${t('history.empty', {}, locale)}`, `  ${t('history.emptyHint', {}, locale)}`);
    return lines.join('\n') + '\n';
  }
  for (const entry of entries) {
    const [icon, statusKey, tone] = statuses[entry.status];
    const status = t(statusKey, {}, locale);
    const workflow = 'workflow' in entry && entry.workflow ? `  ${paint(clip(oneLine(entry.workflow), 58), 'heading')}` : '';
    lines.push(`  ${paint(icon, tone)}  ${paint(oneLine(entry.runId), 'accent')}${workflow}`);
    const journal = 'started' in entry
      ? `  ·  ${plural(entry.started, 'history.started', {}, locale)}  ·  ${plural(entry.reused, 'history.reused', {}, locale)}` : '';
    const mode = 'simulated' in entry && entry.simulated ? `  ·  ${t('history.simulation', {}, locale)}` : '';
    lines.push(`     ${status}${mode}  ·  ${dateTime(entry.updatedAt, locale)}${journal}`);
    if ('failure' in entry && entry.failure) lines.push(`     ${failureLine(entry.failure, locale)}`);
    if ('unfinishedWriters' in entry && entry.unfinishedWriters > 0) {
      lines.push(`     ${plural(entry.unfinishedWriters, 'history.unfinishedWriters', {}, locale)}`);
    }
    if ('incompleteTail' in entry && entry.incompleteTail) lines.push(`     ${t('history.incompleteTail', {}, locale)}`);
    if ('error' in entry) lines.push(`     ${clip(oneLine(entry.diagnostic ? displayMessage(entry.diagnostic, locale) : entry.error), 140)}`);
  }
  const dir = journalDir === '.dw/runs' ? '' : ` --journal-dir ${shellArg(journalDir)}`;
  const first = entries.find((entry) => !('error' in entry));
  if (first) {
    const id = shellArg(first.runId);
    const command = first.runId.startsWith('-') ? `dw inspect${dir} -- ${id}` : `dw inspect ${id}${dir}`;
    lines.push('', `  ${t('history.open', {}, locale)}  ${paint(terminalText(command), 'accent')}`);
  }
  return lines.join('\n') + '\n';
}

function failureLine(failure: JournalFailure, locale: Language): string {
  const line = failure.line === undefined ? '' : `${t('history.line', { line: failure.line }, locale)} · `;
  return clip(`${line}${oneLine(displayMessage(failure, locale))}`, 140);
}

export function renderInspection(snapshot: RunInspection, paint: Paint, locale: Language = currentLocale()): string {
  const lines = ['', heading(paint, t('history.run', { runId: oneLine(snapshot.runId) }, locale))];
  if (snapshot.incompleteTail) lines.push(`  ${paint('!', 'warning')} ${t('history.incompleteLast', {}, locale)}`);
  lines.push('', heading(paint, t('history.generations', {}, locale)));
  if (!snapshot.generations.length) lines.push(`  ${t('history.noGenerations', {}, locale)}`);
  for (const generation of snapshot.generations) {
    const [icon, statusKey, tone] = statuses[generation.unconfirmed ? 'unconfirmed' : generation.status ?? 'incomplete'];
    const status = t(statusKey, {}, locale);
    const metrics = `${plural(generation.started, 'history.started', {}, locale)}  ·  ${plural(generation.reused, 'history.reused', {}, locale)}`;
    const mode = generation.simulated ? `  ·  ${t('history.simulation', {}, locale)}` : '';
    lines.push(`  ${paint(icon, tone)}  #${generation.generation}  ${oneLine(generation.workflow)}  ·  ${status}${mode}  ·  ${metrics}`);
    if (generation.executionId) lines.push(`     ${paint(oneLine(generation.executionId), 'subtle')}`);
    if (generation.failure) lines.push(`     ${failureLine(generation.failure, locale)}`);
    if (generation.discarded) lines.push(`     ${plural(generation.discarded.entries, 'history.discarded', {}, locale)}`);
  }
  lines.push('', heading(paint, t('history.savedCalls', {}, locale)));
  if (!snapshot.replayEntries.length) lines.push(`  ${t('history.noCalls', {}, locale)}`);
  for (const call of snapshot.replayEntries) {
    const [icon, statusKey, tone] = call.status === 'ok' ? ['✓', 'status.ok', 'success'] as const
      : call.status === 'error' ? ['×', 'status.error', 'error'] as const
      : call.status === 'skipped' ? ['–', 'status.skipped', 'subtle'] as const : ['!', 'status.noResult', 'warning'] as const;
    const status = t(statusKey, {}, locale);
    const executor = call.requestedExecutor === undefined ? call.executor : `${call.executor} (${call.requestedExecutor})`;
    const info = [executor, call.slot, `#${call.generation}`, status];
    if (call.usage) info.push(t('history.outputTokens', { count: call.usage.output }, locale));
    lines.push(`  ${paint(icon, tone)}  ${clip(oneLine(call.label), 80)}  ${paint(info.map(oneLine).join('  ·  '), 'subtle')}`);
    if (call.canWrite && call.status === 'unfinished') lines.push(`     ${t('history.possibleWrite', {}, locale)}`);
    if (call.harnessSession) lines.push(`     ${t('history.session', {}, locale)}   ${oneLine(call.harnessSession)}`);
    if (call.worktreePath) lines.push(`     ${t('history.worktree', {}, locale)}  ${oneLine(call.worktreePath)}`);
    if (call.error) lines.push(`     ${oneLine(displayMessage(call.error, locale))}`);
    if (Object.hasOwn(call, 'value')) lines.push(indent(indent(textBlock(call.value, locale))));
  }
  return lines.join('\n') + '\n';
}
