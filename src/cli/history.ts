import { lstat, opendir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { errorInfo, resolveLanguage, WorkflowError, type Diagnostic } from '../errors.js';
import { currentLocale, localizeDescriptor, withLocale, type Language } from '../i18n.js';
import type { RunStatus } from '../events/types.js';
import { FileJournal } from '../journal/file-journal.js';
import { addUsage, emptyUsage, type Usage } from '../executor/types.js';
import { JOURNAL_FILE, readJournal } from '../journal/format.js';
import type { JournalFailure } from '../journal/types.js';

interface HistoryIdentity {
  runId: string;
  path: string;
  /** Time of the last journal modification, in milliseconds since the Unix epoch. */
  updatedAt: number;
}

interface HistorySummary extends HistoryIdentity {
  /** An incomplete run can still be running. The listing does not inspect locks. */
  status: RunStatus | 'incomplete' | 'unconfirmed';
  generation?: number;
  workflow?: string;
  simulated?: true;
  /** Why the latest generation failed. `error` is kept for journals that cannot be read. */
  failure?: JournalFailure;
  /** Time spent in the latest generation. Absent from older journals and unfinished runs. */
  durationMs?: number;
  /** Usage of the agents started in the latest generation. Reused results cost nothing. */
  usage: Usage;
  /** Harnesses asked for by the agents of the run, or used when the script did not choose. */
  executors: readonly string[];
  started: number;
  reused: number;
  incompleteTail: boolean;
  unfinishedWriters: number;
}

interface HistoryProblem extends HistoryIdentity {
  status: 'corrupt' | 'unreadable';
  error: string;
  diagnostic?: Diagnostic;
}

export type WorkflowRunHistoryEntry = HistorySummary | HistoryProblem;

const STAT_BATCH_SIZE = 32;

/** Lists the latest run journals without opening or changing any run for execution. */
export async function listWorkflowRuns(journalDir: string, limit: number, locale: Language = currentLocale()): Promise<WorkflowRunHistoryEntry[]> {
  const resolved = resolveLanguage(locale);
  return withLocale(resolved, () => listWorkflowRunsLocalized(journalDir, limit));
}

async function listWorkflowRunsLocalized(journalDir: string, limit: number): Promise<WorkflowRunHistoryEntry[]> {
  if (journalDir === '') throw new WorkflowError('INVALID_RUN_OPTIONS', 'history journalDir must name a directory', { messageKey: 'history.journalDirectory' });
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new WorkflowError('INVALID_RUN_OPTIONS', 'history limit must be a positive integer', { messageKey: 'history.limit' });
  }
  const root = resolve(journalDir);
  let directory;
  try {
    directory = await opendir(root);
  } catch (error) {
    if (isMissing(error)) return [];
    throw new WorkflowError('JOURNAL_IO', `cannot list run journals in ${root}: ${errorInfo(error).message}`, {
      cause: error,
      messageKey: 'history.listFailed',
      params: { path: root, detail: errorInfo(error).message },
    });
  }

  const candidates: Array<HistoryIdentity | HistoryProblem> = [];
  const batch: Array<Promise<HistoryIdentity | HistoryProblem | undefined>> = [];
  const collectBatch = async () => {
    for (const entry of await Promise.all(batch)) {
      if (entry !== undefined) candidates.push(entry);
    }
    batch.length = 0;
    // Trim in batches so the scan uses space proportional to the requested list.
    if (candidates.length >= 2 * limit) {
      candidates.sort(compareRecent);
      candidates.length = limit;
    }
  };
  for await (const entry of directory) {
    if (!entry.isDirectory()) continue;
    batch.push(findJournal(root, entry.name));
    if (batch.length === STAT_BATCH_SIZE) await collectBatch();
  }
  await collectBatch();

  candidates.sort(compareRecent);
  const entries: WorkflowRunHistoryEntry[] = [];
  // A single journal may be large. Parse selected journals one at a time.
  for (const candidate of candidates.slice(0, limit)) {
    entries.push('error' in candidate ? candidate : await summarize(root, candidate));
  }
  return entries;
}

async function findJournal(root: string, runId: string): Promise<HistoryIdentity | HistoryProblem | undefined> {
  const runDir = join(root, runId);
  const path = join(runDir, JOURNAL_FILE);
  try {
    const info = await lstat(path);
    const entry = { runId, path, updatedAt: info.mtimeMs };
    if (!info.isFile()) return {
      ...entry,
      status: 'corrupt',
      error: 'the journal is not a regular file',
      diagnostic: localizeDescriptor({ code: 'JOURNAL_FORMAT', message: 'the journal is not a regular file', messageKey: 'history.notRegular' }),
    };
    return entry;
  } catch (error) {
    if (isMissing(error)) return undefined;
    const info = await lstat(runDir).catch(() => undefined);
    return { runId, path, updatedAt: info?.mtimeMs ?? 0, status: 'unreadable', error: errorInfo(error).message, diagnostic: errorInfo(error) };
  }
}

async function summarize(root: string, entry: HistoryIdentity): Promise<WorkflowRunHistoryEntry> {
  try {
    // Use the same run ID validation and journal parser as inspect and resume.
    const journal = new FileJournal({ dir: root, runId: entry.runId });
    const state = await readJournal(journal.path, entry.runId);
    const latest = state.generations.at(-1);
    const unfinishedWriters = latest === undefined ? 0 : state.entries.filter(
      (call) => call.generation === latest.generation && call.canWrite && call.outcome === undefined,
    ).length;
    const usage = emptyUsage();
    const executors = new Set<string>();
    for (const call of state.entries) {
      executors.add(call.content.requestedExecutor ?? call.content.executor);
      if (call.generation === latest?.generation && call.outcome) addUsage(usage, call.outcome.usage);
    }
    return {
      ...entry,
      status: latest?.unconfirmed ? 'unconfirmed' : latest?.status ?? 'incomplete',
      ...(latest === undefined ? {} : { generation: latest.generation, workflow: latest.workflow }),
      ...(latest?.simulated === undefined ? {} : { simulated: latest.simulated }),
      ...(latest?.failure === undefined ? {} : { failure: localizeDescriptor(latest.failure) }),
      ...(latest?.durationMs === undefined ? {} : { durationMs: latest.durationMs }),
      usage,
      executors: [...executors],
      started: latest?.started ?? 0,
      reused: latest?.reused ?? 0,
      incompleteTail: state.validLength < state.size,
      unfinishedWriters,
    };
  } catch (error) {
    const corrupt = error instanceof WorkflowError && (error.code === 'JOURNAL_FORMAT' || error.code === 'INVALID_RUN_OPTIONS');
    return { ...entry, status: corrupt ? 'corrupt' : 'unreadable', error: errorInfo(error).message, diagnostic: errorInfo(error) };
  }
}

function compareRecent(left: HistoryIdentity, right: HistoryIdentity): number {
  if (left.updatedAt !== right.updatedAt) return right.updatedAt - left.updatedAt;
  if (left.runId === right.runId) return 0;
  return left.runId < right.runId ? -1 : 1;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}
