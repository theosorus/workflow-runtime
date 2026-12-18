import type { AgentCallRef, RunEvent, RunStatus } from '../../events/types.js';
import type { Usage } from '../../executor/types.js';
import { displayMessage, t } from '../../i18n.js';
import type { RunPayload } from '../run-view.js';
import { clip, oneLine } from '../terminal.js';
import type { StudioAgent, StudioRun } from './types.js';

type TerminalRecord = RunPayload & { type: 'run.result'; status: RunStatus; exitCode: number };

/** Projects dw's NDJSON into the terminal app's live state. */
export class StudioRunFeed {
  private readonly agentIndexes = new Map<string, number>();
  private readonly latestUsage = new Map<string, Usage>();
  private costsReported = 0;
  receivedResult = false;

  constructor(readonly run: StudioRun) {}

  receive(line: string): void {
    const record = JSON.parse(line) as RunEvent | TerminalRecord;
    if (record.type === 'run.result') {
      this.finish(record);
      return;
    }
    switch (record.type) {
      case 'run.start':
        this.run.id = record.runId;
        this.run.title = record.meta.name;
        this.run.startedAt = record.ts;
        this.run.budget = record.budget;
        this.log(record.journal?.resumed ? t('studio.log.resumed') : t('studio.log.started'));
        break;
      case 'phase':
        this.run.phase = record.title;
        this.log(t('studio.log.phase', { title: record.title }));
        break;
      case 'agent.start':
        this.agent(record.call).status = 'running';
        this.log(t('studio.log.agentStarted', { label: record.call.label }));
        break;
      case 'agent.cached':
        this.agent(record.call).status = 'cached';
        this.log(t('studio.log.cached', { label: record.call.label }));
        break;
      case 'agent.usage':
        this.recordUsage(record.call, record.usage);
        break;
      case 'agent.end':
      case 'agent.error': {
        const agent = this.agent(record.call);
        const error = record.type === 'agent.error' ? displayMessage(record.error) : undefined;
        agent.status = record.type === 'agent.error' ? 'error' : record.status;
        agent.durationMs = record.durationMs;
        delete agent.tool;
        if (record.harness?.model) agent.model = record.harness.model;
        if (error !== undefined) agent.detail = error;
        this.recordUsage(record.call, record.usage);
        this.log(error !== undefined ? `${record.call.label} · ${error}` : t('studio.log.finished', { label: record.call.label }));
        if (record.worktree?.kept) this.log(t('studio.log.worktree', { path: record.worktree.path }));
        break;
      }
      case 'agent.activity': {
        const agent = this.agent(record.call);
        if (record.activity.kind === 'tool-call') {
          agent.tool = record.activity.tool;
          this.log(`${record.call.label} · ${record.activity.tool}`);
        } else if (record.activity.kind === 'tool-result') {
          delete agent.tool;
        } else {
          const text = record.activity.kind === 'notice' ? displayMessage(record.activity) : record.activity.text;
          agent.detail = clip(oneLine(text), 280);
          this.log(`${record.call.label} · ${text}`);
        }
        break;
      }
      case 'permission.gap':
        this.log(t('studio.log.permissions', { message: displayMessage(record) }));
        break;
      case 'log':
        this.log(record.message);
        break;
      case 'run.end':
        this.run.durationMs = record.durationMs;
        this.setUsage(record.usage);
        break;
    }
  }

  log(message: string): void {
    const text = oneLine(message);
    if (!text) return;
    this.run.activity.push(clip(text, 420));
    if (this.run.activity.length > 160) this.run.activity.shift();
  }

  private finish(record: TerminalRecord): void {
    this.receivedResult = true;
    const partial = record.exitCode !== 0 || (record.issues?.length ?? 0) > 0 || record.agents?.some((agent) => agent.status === 'error');
    this.run.state = record.status === 'completed' && partial ? 'partial' : record.status;
    if (record.runId) this.run.id = record.runId;
    if (record.usage) this.setUsage(record.usage);
    if (record.agents) {
      this.run.agents = record.agents.map((snapshot) => {
        const agent = this.agent(snapshot);
        agent.status = snapshot.status === 'running' ? 'unfinished' : snapshot.status;
        agent.output = snapshot.usage.output;
        agent.durationMs = snapshot.durationMs;
        delete agent.tool;
        if (snapshot.harness?.model) agent.model = snapshot.harness.model;
        if (snapshot.error) agent.detail = displayMessage(snapshot.error);
        return agent;
      });
    }
    if (record.error) this.run.error = `${record.error.code ?? t('studio.log.error')} · ${displayMessage(record.error)}`;
    for (const issue of record.issues ?? []) this.log(t('studio.log.branch', { index: issue.index + 1, message: displayMessage(issue.error) }));
    if (Object.hasOwn(record, 'result')) this.run.result = record.result;
  }

  private setUsage(usage: Usage): void {
    this.run.output = usage.output;
    this.run.input = usage.input;
    if (usage.costUsd === undefined) delete this.run.costUsd;
    else this.run.costUsd = usage.costUsd;
  }

  private recordUsage(call: AgentCallRef, usage: Usage): void {
    const previous = this.latestUsage.get(call.callId);
    this.latestUsage.set(call.callId, usage);
    this.agent(call).output = usage.output;
    this.run.output += usage.output - (previous?.output ?? 0);
    this.run.input += usage.input - (previous?.input ?? 0);
    if (previous?.costUsd !== undefined) this.costsReported--;
    if (usage.costUsd !== undefined) this.costsReported++;
    if (this.costsReported === 0) delete this.run.costUsd;
    else this.run.costUsd = (this.run.costUsd ?? 0) + (usage.costUsd ?? 0) - (previous?.costUsd ?? 0);
  }

  private agent(call: AgentCallRef): StudioAgent {
    const found = this.agentIndexes.get(call.callId);
    if (found !== undefined) return this.run.agents[found]!;
    const agent: StudioAgent = { label: call.label, executor: call.executor, status: 'running', output: 0 };
    if (call.model) agent.model = call.model;
    this.agentIndexes.set(call.callId, this.run.agents.length);
    this.run.agents.push(agent);
    return agent;
  }
}
