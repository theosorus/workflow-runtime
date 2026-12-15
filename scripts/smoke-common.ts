/**
 * Helpers shared by the smoke scripts. The scripts run on the built runtime
 * (`npm run build`, then `node scripts/<name>.ts`): '#dw' resolves to
 * dist/index.js at run time and to src/index.ts for the type checker.
 */

import { execFile } from 'node:child_process';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RunEvent } from '#dw';

export interface CommandResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

export function command(file: string, args: string[], timeoutMs = 20_000): Promise<CommandResult> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, encoding: 'utf8' }, (error, stdout, stderr) => {
      resolve({ ok: error === null, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

/** An empty working directory for the agents, outside any repository. */
export function scratchDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), `dw-smoke-${prefix}-`));
}

export function print(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

/** Prints why the smoke test did not run, and exits without failing. */
export function skip(reason: string): never {
  print({ status: 'skipped', reason });
  process.exit(0);
}

/** What the events of a run say, in a few lines. */
export function eventSummary(events: RunEvent[]) {
  const counts: Record<string, number> = {};
  const activity: Record<string, number> = {};
  const notices: string[] = [];
  const gaps: string[] = [];
  for (const event of events) {
    counts[event.type] = (counts[event.type] ?? 0) + 1;
    if (event.type === 'agent.activity') {
      activity[event.activity.kind] = (activity[event.activity.kind] ?? 0) + 1;
      if (event.activity.kind === 'notice') notices.push(`${event.activity.code ?? ''} ${event.activity.message}`.trim());
    }
    if (event.type === 'permission.gap') gaps.push(`${event.gap}: ${event.message}`);
  }
  return { counts, activity, notices, gaps };
}

/**
 * Variables an enclosing Claude Code session sets for itself. A smoke test
 * started from inside Claude Code removes them, so that the Claude Code it
 * starts is a session of its own.
 */
export const ENCLOSING_SESSION_VARIABLES = [
  'CLAUDECODE',
  'CLAUDE_PID',
  'CLAUDE_EFFORT',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_CHILD_NOTES_DIR',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_STARTER_READS_FOLDER_SETTINGS',
];
