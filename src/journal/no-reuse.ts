import type { Journal, JournalCall, JournalDecision, JournalOutcome, JournalRunSummary } from './types.js';

export interface NoReuseJournalEntry {
  call: JournalCall;
  outcome?: JournalOutcome;
}

/**
 * Journal that runs every call live and keeps what it saw in memory. It is
 * the default journal, and lets tests and clients inspect identities.
 */
export class NoReuseJournal implements Journal {
  readonly entries: NoReuseJournalEntry[] = [];
  summary?: JournalRunSummary;
  private readonly byCallId = new Map<string, NoReuseJournalEntry>();

  async begin(call: JournalCall): Promise<JournalDecision> {
    const entry: NoReuseJournalEntry = { call };
    this.entries.push(entry);
    this.byCallId.set(call.callId, entry);
    return { kind: 'live' };
  }

  async record(call: JournalCall, outcome: JournalOutcome): Promise<void> {
    const entry = this.byCallId.get(call.callId);
    if (entry) entry.outcome = outcome;
  }

  async end(summary: JournalRunSummary): Promise<void> {
    this.summary = summary;
  }
}
