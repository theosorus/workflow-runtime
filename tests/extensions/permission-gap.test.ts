import { describe, expect, it } from 'vitest';
import { FakeExecutor } from '../../src/executor/fake.js';
import { translateClaudePermissions } from '../../src/executor/claude-code.js';
import { translateOpenCodePermissions } from '../../src/executor/opencode.js';
import { resolveTool } from '../../src/executor/tools.js';
import type { AgentPermissions } from '../../src/executor/types.js';
import { eventsOf, run } from '../helpers.js';

describe('permission gaps (D6)', () => {
  it('treats inherited object names as native tools in both permission translators', () => {
    const allow = ['constructor', '__proto__'];
    expect(resolveTool('Agent')).toEqual({ kind: 'abstract', tool: 'task', name: 'Agent' });
    for (const name of allow) expect(resolveTool(name)).toEqual({ kind: 'native', name });
    const permissions = { mode: 'write', tools: { allow } } as const;
    expect(translateClaudePermissions(permissions).tools).toEqual(allow);
    expect(translateOpenCodePermissions(permissions).grant).toEqual(allow);
  });
  it('reads an empty allow list as "no tool", never as "every tool"', async () => {
    const permissions: AgentPermissions = { mode: 'write', tools: { allow: [] } };
    const claude = translateClaudePermissions(permissions);
    expect(claude.tools).toEqual([]);
    expect(claude.strictMcpConfig).toBe(true);
    const opencode = translateOpenCodePermissions(permissions);
    expect(opencode).toMatchObject({ restrictive: true, grant: [] });
    // An executor that cannot apply tool lists says so.
    const executor = new FakeExecutor({ capabilities: { toolLists: false } });
    const result = await run("return await agent('think', { dw: { permissions: { tools: { allow: [] } } } })", { executor });
    expect(eventsOf(result.events, 'permission.gap').map((gap) => gap.gap)).toEqual(['tool-lists']);
  });

  it('signals read-only on an executor that cannot enforce it, runs the agent, and counts it as a writer', async () => {
    const executor = new FakeExecutor({ capabilities: { enforceReadOnly: false } });
    const result = await run("return await agent('look', { dw: { permissions: { mode: 'read-only' } } })", { executor });
    expect(result.result).toBe('fake: look');
    const gaps = eventsOf(result.events, 'permission.gap');
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toMatchObject({ gap: 'read-only', requested: { mode: 'read-only' }, call: { callId: 'a0', executor: 'fake' } });
    expect(result.journal.entries[0]?.call.canWrite).toBe(true);
    expect(eventsOf(result.events, 'agent.start')[0]?.canWrite).toBe(true);
    expect(result.agents[0]?.canWrite).toBe(true);
    // The gap is reported before the agent starts.
    const types = result.events.map((e) => e.type);
    expect(types.indexOf('permission.gap')).toBeLessThan(types.indexOf('agent.start'));
  });

  it('counts a read-only agent as read-only when the executor enforces it', async () => {
    const executor = new FakeExecutor({ capabilities: { enforceReadOnly: true } });
    const result = await run("return await agent('look', { dw: { permissions: { mode: 'read-only' } } })", { executor });
    expect(eventsOf(result.events, 'permission.gap')).toHaveLength(0);
    expect(result.journal.entries[0]?.call.canWrite).toBe(false);
  });

  it('signals tool lists on an executor that cannot apply them', async () => {
    const executor = new FakeExecutor({ capabilities: { toolLists: false } });
    const result = await run("return await agent('x', { dw: { permissions: { tools: { deny: ['Bash'] } } } })", { executor });
    expect(eventsOf(result.events, 'permission.gap').map((e) => e.gap)).toEqual(['tool-lists']);
  });

  it('reports both gaps when both apply', async () => {
    const executor = new FakeExecutor({ capabilities: { toolLists: false, enforceReadOnly: false } });
    const result = await run("return await agent('x', { dw: { permissions: { mode: 'read-only', tools: { allow: ['Read'] } } } })", { executor });
    expect(eventsOf(result.events, 'permission.gap').map((e) => e.gap)).toEqual(['read-only', 'tool-lists']);
  });

  it('reports no gap for the default write mode', async () => {
    const executor = new FakeExecutor({ capabilities: { toolLists: false, enforceReadOnly: false } });
    const result = await run("return await agent('x')", { executor });
    expect(eventsOf(result.events, 'permission.gap')).toHaveLength(0);
    expect(result.journal.entries[0]?.call.canWrite).toBe(true);
  });
});
