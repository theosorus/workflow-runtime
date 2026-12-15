/**
 * Smoke test of the Claude Code adapter: one agent, model haiku, a trivial
 * prompt, read-only, with a schema (native structured output). Spends a few
 * hundred tokens. Skipped when the SDK is missing or Claude Code is not
 * authenticated.
 *
 *   npm run smoke:claude-code
 */

import { ClaudeCodeExecutor, runWorkflow, type RunEvent } from '#dw';
import { ENCLOSING_SESSION_VARIABLES, command, eventSummary, print, scratchDir, skip } from '#smoke';

try {
  await import('@anthropic-ai/claude-agent-sdk');
} catch (error) {
  skip(`@anthropic-ai/claude-agent-sdk is not installed: ${String(error)}`);
}

// Authentication: an API key in the environment, or the login of the claude CLI.
const auth = await command('claude', ['auth', 'status']);
let loggedIn = Boolean(process.env['ANTHROPIC_API_KEY']);
let authMethod = loggedIn ? 'ANTHROPIC_API_KEY' : 'none';
if (!loggedIn && auth.ok) {
  try {
    const status = JSON.parse(auth.stdout) as { loggedIn?: boolean; authMethod?: string };
    loggedIn = status.loggedIn === true;
    authMethod = status.authMethod ?? 'unknown';
  } catch {
    // not JSON: older CLI
  }
}
if (!loggedIn) skip('Claude Code is not authenticated (no ANTHROPIC_API_KEY, `claude auth status` does not say loggedIn)');

const nested = process.env['CLAUDE_CODE_SESSION_ID'] !== undefined;
const removed = nested ? ENCLOSING_SESSION_VARIABLES.filter((name) => process.env[name] !== undefined) : [];
const env = Object.fromEntries(removed.map((name) => [name, undefined]));

const cwd = await scratchDir('claude-code');
const executor = new ClaudeCodeExecutor({ ...(nested ? { env } : {}), persistSession: false });
const events: RunEvent[] = [];
const started = Date.now();
try {
  const run = await runWorkflow({
    script: `export const meta = { name: 'smoke-claude-code', description: 'One trivial agent on Claude Code' }
return await agent('Reply with the single word pong.', {
  label: 'pong',
  model: 'haiku',
  schema: { type: 'object', properties: { word: { type: 'string' } }, required: ['word'] },
  dw: { permissions: { mode: 'read-only' } },
})`,
    executors: [executor],
    cwd,
    onEvent: (event) => events.push(event),
  });
  const agent = run.agents[0];
  print({
    status: 'ok',
    authMethod,
    removedEnclosingSessionVariables: removed,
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
}
