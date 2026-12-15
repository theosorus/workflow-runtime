/**
 * Smoke test of the OpenCode adapter: one agent with OpenCode's default
 * model, a trivial prompt, read-only. Skipped when opencode is not installed
 * or has no provider configured.
 *
 *   npm run smoke:opencode
 */

import { OpenCodeExecutor, connectOpenCode, runWorkflow, type OpenCodeConnection, type RunEvent } from '#dw';
import { command, eventSummary, print, scratchDir, skip } from '#smoke';

const version = await command('opencode', ['--version']);
if (!version.ok) skip(`opencode is not installed or does not start: ${version.stderr.trim() || 'no output'}`);

const cwd = await scratchDir('opencode');
let connection: OpenCodeConnection;
try {
  connection = await connectOpenCode();
} catch (error) {
  skip(`cannot start opencode serve: ${String(error)}`);
}
const { providers, default: defaults } = await connection.api.providers({ directory: cwd });
if (providers.length === 0) {
  await connection.close();
  skip('OpenCode has no provider configured (opencode providers login)');
}

const executor = new OpenCodeExecutor({ connect: async () => connection });
const events: RunEvent[] = [];
const started = Date.now();
try {
  const run = await runWorkflow({
    script: `export const meta = { name: 'smoke-opencode', description: 'One trivial agent on OpenCode' }
return await agent('Reply with the single word pong.', { label: 'pong', dw: { permissions: { mode: 'read-only' } } })`,
    executors: [executor],
    cwd,
    onEvent: (event) => events.push(event),
  });
  const agent = run.agents[0];
  print({
    status: 'ok',
    opencode: version.stdout.trim(),
    server: connection.url,
    providers: providers.map((p) => p.id),
    defaultModels: defaults,
    cwd,
    durationMs: Date.now() - started,
    result: run.result,
    usage: run.usage,
    harness: agent?.harness,
    canWrite: agent?.canWrite,
    ...(agent?.error ? { agentError: agent.error } : {}),
    events: eventSummary(events),
  });
} catch (error) {
  print({ status: 'failed', error: String(error), events: eventSummary(events), lastEvents: events.slice(-5) });
  process.exitCode = 1;
} finally {
  await executor.close();
}
