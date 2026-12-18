import { WorkflowError, resolveLanguage, type Diagnostic } from '../errors.js';
import { currentLocale, localizeDescriptor, withLocale, type Language } from '../i18n.js';
import type { Usage } from '../executor/types.js';
import { localizeGap, type PermissionGap } from '../executor/permissions.js';
import type { RunStatus } from '../events/types.js';
import { FileJournal } from './file-journal.js';
import { readJournal } from './format.js';
import type { JournalDiscard, JournalFailure } from './types.js';

export interface InspectRunOptions {
  journalDir: string;
  runId: string;
  includeResults?: boolean;
  locale?: Language;
}

export interface RunInspection {
  version: 1;
  locale?: Language;
  runId: string;
  incompleteTail: boolean;
  generations: Array<{
    generation: number;
    executionId?: string;
    simulated?: true;
    workflow: string;
    started: number;
    reused: number;
    status?: RunStatus;
    /** Why this generation failed. Older journals do not record it. */
    failure?: JournalFailure;
    durationMs?: number;
    unconfirmed?: boolean;
    discarded?: JournalDiscard;
  }>;
  /** Calls carried forward by the journal, including failures and unfinished calls. */
  replayEntries: Array<{
    generation: number;
    callId: string;
    slot: string;
    label: string;
    executor: string;
    requestedExecutor?: string;
    canWrite: boolean;
    worktreePath?: string;
    harnessSession?: string;
    status: 'ok' | 'skipped' | 'error' | 'unfinished';
    usage?: Usage;
    permissionGaps?: PermissionGap[];
    error?: Diagnostic;
    value?: unknown;
  }>;
}

/** Reads a snapshot of durable records without locking or altering the run. */
export async function inspectWorkflowRun(options: InspectRunOptions): Promise<RunInspection> {
  const locale = options.locale === undefined ? currentLocale() : resolveLanguage(options.locale);
  return withLocale(locale, () => inspectWorkflowRunLocalized(options, locale));
}

async function inspectWorkflowRunLocalized({ journalDir, runId, includeResults = false }: InspectRunOptions, locale: Language): Promise<RunInspection> {
  if (typeof journalDir !== 'string' || journalDir === '' || typeof runId !== 'string') {
    throw new WorkflowError('INVALID_RUN_OPTIONS', 'inspectWorkflowRun requires journalDir and runId');
  }
  const { path } = new FileJournal({ dir: journalDir, runId });
  const state = await readJournal(path, runId);
  return {
    version: 1,
    locale,
    runId,
    incompleteTail: state.validLength < state.size,
    generations: state.generations.map(({ generation, executionId, simulated, workflow, started, reused, status, failure, durationMs, unconfirmed, discarded }) => ({
      generation, workflow, started, reused,
      ...(executionId === undefined ? {} : { executionId }),
      ...(simulated === undefined ? {} : { simulated }),
      ...(status === undefined ? {} : { status }),
      ...(failure === undefined ? {} : { failure: localizeDescriptor(failure, locale) }),
      ...(durationMs === undefined ? {} : { durationMs }),
      ...(unconfirmed === undefined ? {} : { unconfirmed }),
      ...(discarded === undefined ? {} : { discarded }),
    })),
    replayEntries: state.entries.map(({ generation, callId, slot, label, content, canWrite, worktreePath, outcome }) => ({
      generation, callId, slot, label, executor: content.executor, canWrite, status: outcome?.status ?? 'unfinished',
      ...(content.requestedExecutor === undefined ? {} : { requestedExecutor: content.requestedExecutor }),
      ...(outcome === undefined ? {} : { usage: outcome.usage }),
      ...(outcome?.permissionGaps === undefined ? {} : { permissionGaps: outcome.permissionGaps.map((gap) => localizeGap(gap, locale)) }),
      ...(outcome?.error === undefined ? {} : { error: localizeDescriptor(outcome.error, locale) }),
      ...(worktreePath === undefined ? {} : { worktreePath }),
      ...(outcome?.harnessSession === undefined ? {} : { harnessSession: outcome.harnessSession }),
      ...(includeResults && outcome?.status === 'ok' ? { value: outcome.value } : {}),
    })),
  };
}
