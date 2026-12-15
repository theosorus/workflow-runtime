/**
 * Real mini workflow on OpenCode: a pipeline of 2 stages over 2 items
 * (scripts/fixtures/mini-pipeline.workflow.js), journaled, then resumed
 * unchanged. The resume must serve the 4 agents from the journal and spend
 * nothing. Skipped when opencode is not installed or has no provider.
 * The resume is not attempted when the first run did not fully succeed:
 * failed calls would run again and could spend.
 *
 *   npm run smoke:opencode-workflow -- [provider/model]
 *
 * Without a model, OpenCode picks its default one.
 */

import { fileURLToPath } from 'node:url';
import { OpenCodeExecutor, connectOpenCode, runWorkflow, type OpenCodeConnection, type RunEvent } from '#dw';
import { command, eventSummary, print, scratchDir, skip } from '#smoke';

const version = await command('opencode', ['--version']);
if (!version.ok) skip(`opencode is not installed or does not start: ${version.stderr.trim() || 'no output'}`);

const cwd = await scratchDir('opencode-workflow');
const journalDir = await scratchDir('opencode-journal');
const scriptPath = fileURLToPath(new URL('./fixtures/mini-pipeline.workflow.js', import.meta.url));
const model = process.argv[2];
const args = model === undefined ? undefined : { model };

let connection: OpenCodeConnection;
try {
  connection = await connectOpenCode();
} catch (error) {
  skip(`cannot start opencode serve: ${String(error)}`);
}
if ((await connection.api.providers({ directory: cwd })).providers.length === 0) {
  await connection.close();
  skip('OpenCode has no provider configured (opencode providers login)');
}

const executor = new OpenCodeExecutor({ connect: async () => connection });
const firstEvents: RunEvent[] = [];
const resumeEvents: RunEvent[] = [];
try {
  const startedFirst = Date.now();
  const first = await runWorkflow({ scriptPath, args, executors: [executor], cwd, journalDir, onEvent: (e) => firstEvents.push(e) });
  const firstMs = Date.now() - startedFirst;
  const describeFirst = {
    runId: first.runId,
    durationMs: firstMs,
    result: first.result,
    usage: first.usage,
    agents: first.agents.map((a) => ({
      label: a.label,
      slot: a.slot,
      status: a.status,
      canWrite: a.canWrite,
      model: a.harness?.model,
      output: a.usage.output,
      ...(a.error ? { error: `${a.error.code}: ${a.error.message}` } : {}),
    })),
    events: eventSummary(firstEvents),
  };
  if (first.agents.length !== 4 || first.agents.some((a) => a.status !== 'ok')) {
    print({ status: 'failed', reason: 'the first run did not fully succeed; resume not attempted', model: model ?? 'OpenCode default', first: describeFirst });
    process.exitCode = 1;
  } else {
    await resume(first.runId, describeFirst, first.result, first.journal);
  }
} catch (error) {
  print({ status: 'failed', error: String(error), first: eventSummary(firstEvents), resume: eventSummary(resumeEvents) });
  process.exitCode = 1;
} finally {
  await executor.close();
}

async function resume(runId: string, describeFirst: unknown, firstResult: unknown, journal: unknown): Promise<void> {
  const startedResume = Date.now();
  const resumed = await runWorkflow({
    scriptPath,
    executors: [executor],
    cwd,
    journalDir,
    resumeFrom: runId,
    args,
    onEvent: (e) => resumeEvents.push(e),
  });
  const resumeMs = Date.now() - startedResume;

  const allCached = resumed.agents.length === 4 && resumed.agents.every((a) => a.status === 'cached');
  const sameResult = JSON.stringify(resumed.result) === JSON.stringify(firstResult);
  const spentNothing = resumed.usage.output === 0 && resumed.usage.input === 0;
  const ok = allCached && sameResult && spentNothing;
  print({
    status: ok ? 'ok' : 'failed',
    opencode: version.stdout.trim(),
    model: model ?? 'OpenCode default',
    cwd,
    journal,
    first: describeFirst,
    resume: {
      durationMs: resumeMs,
      generation: resumed.journal?.generation,
      result: resumed.result,
      usage: resumed.usage,
      agents: resumed.agents.map((a) => ({ label: a.label, status: a.status, rerun: a.rerun?.reason })),
      checks: { allCached, sameResult, spentNothing },
      events: eventSummary(resumeEvents),
    },
  });
  if (!ok) process.exitCode = 1;
}
