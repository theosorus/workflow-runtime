import type { RunEvent, RunEventOf, RunStatus } from '../events/types.js';
import type { ScriptIssue } from '../errors.js';
import type { Usage } from '../executor/types.js';
import { currentLocale, displayMessage, hasMessage, plural, t, type Language, type LocalizedDescriptor, type MessageKey } from '../i18n.js';
import type { RunResult } from '../run.js';
import { clip, cost, duration, heading, indent, oneLine, palette, shellArg, terminalText, textBlock, type Paint } from './terminal.js';

interface CliError extends LocalizedDescriptor {
  issues?: ScriptIssue[];
  stack?: string;
}

export interface RunPayload extends Partial<RunResult> {
  status?: RunStatus;
  error?: CliError;
}

interface ViewOptions {
  color: boolean;
  stderrColor: boolean;
  columns?: () => number;
  stderr: (text: string) => void;
  stdout: (text: string) => unknown;
  journalDir?: string;
  model?: string;
  locale?: Language;
}

export function errorBlock(error: CliError, paint: Paint, locale: Language = currentLocale()): string {
  const hint = hintFor(error.code, locale);
  const issues = (error.issues ?? []).map((issue) => {
    const line = issue.line === undefined ? '' : `${t('cli.line', { line: issue.line }, locale)} · `;
    return `${line}${oneLine(displayMessage(issue, locale))}`;
  });
  return [
    error.code ? paint(oneLine(error.code), 'error') : undefined,
    terminalText(displayMessage(error, locale)),
    ...issues,
    hint ? paint(hint, 'subtle') : undefined,
  ].filter((line) => line !== undefined).join('\n');
}

interface Activity {
  label: string;
  output: number;
  tool?: string;
}

const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

export class RunView {
  private readonly paint: Paint;
  private readonly paintLive: Paint;
  private readonly locale: Language;
  private readonly active = new Map<string, Activity>();
  private started: RunEventOf<'run.start'> | undefined;
  private ended: RunEventOf<'run.end'> | undefined;
  private timer: NodeJS.Timeout | undefined;
  private frame = 0;
  private painted = false;
  private output = 0;
  private readonly warnings = new Set<string>();

  constructor(private readonly options: ViewOptions) {
    this.paint = palette(options.color);
    this.paintLive = palette(options.stderrColor);
    this.locale = options.locale ?? currentLocale();
  }

  readonly onEvent = (event: RunEvent): void => {
    switch (event.type) {
      case 'run.start':
        this.started = event;
        this.header(event);
        if (this.options.columns) {
          this.timer = setInterval(() => this.draw(), 125).unref();
          this.draw();
        }
        break;
      case 'phase':
        this.line(this.paintLive(`·  ${oneLine(event.title)}`, 'accent'));
        break;
      case 'agent.start': {
        const label = oneLine(event.call.label) || event.call.slot;
        this.active.set(event.call.callId, { label, output: 0 });
        const model = event.call.model ? ` · ${oneLine(event.call.model)}` : '';
        const executor = event.call.requestedExecutor === undefined ? oneLine(event.call.executor)
          : t('run.simulationRequested', { executor: oneLine(event.call.requestedExecutor) }, this.locale);
        const retry = event.rerun ? ` · ${t('run.rerun', { reason: rerunReason(event.rerun.reason, this.locale) }, this.locale)}` : '';
        this.line(`  ${this.paintLive('→', 'accent')} ${clip(label, 100)}  ${this.paintLive(`${executor}${model}${retry}`, 'subtle')}`);
        break;
      }
      case 'agent.usage': {
        const agent = this.active.get(event.call.callId);
        if (agent) agent.output = event.usage.output;
        break;
      }
      case 'agent.cached':
        this.line(`  ${this.paintLive('↺', 'accent')} ${clip(oneLine(event.call.label), 100)}  ${this.paintLive(t('run.cachedFromJournal', {}, this.locale), 'subtle')}`);
        for (const gap of event.originalPermissionGaps ?? []) {
          this.warn(t('run.initialCall', { message: displayMessage(gap, this.locale) }, this.locale));
        }
        break;
      case 'agent.end':
      case 'agent.error': {
        this.active.delete(event.call.callId);
        this.output += event.usage.output;
        const failed = event.type === 'agent.error';
        const skipped = !failed && event.status === 'skipped';
        const marker = failed ? this.paintLive('×', 'error') : skipped ? this.paintLive('–', 'warning') : this.paintLive('✓', 'success');
        const detail = failed
          ? ` · ${clip(oneLine(displayMessage(event.error, this.locale)), 110)}`
          : skipped ? ` · ${t('run.skipped', {}, this.locale)}` : '';
        this.line(`  ${marker} ${clip(oneLine(event.call.label), 100)}  ${this.paintLive(`${duration(event.durationMs, this.locale)}${detail}`, failed ? 'error' : 'subtle')}`);
        break;
      }
      case 'agent.activity': {
        const agent = this.active.get(event.call.callId);
        const activity = event.activity;
        if (agent && activity.kind === 'tool-call') agent.tool = oneLine(activity.tool);
        if (agent && activity.kind === 'tool-result') delete agent.tool;
        if (activity.kind === 'notice' && activity.level === 'warning') this.warn(displayMessage(activity, this.locale));
        break;
      }
      case 'permission.gap':
        this.warn(displayMessage(event, this.locale));
        break;
      case 'log':
        this.line(`  ${this.paintLive('·', 'subtle')} ${clip(oneLine(event.message), 180)}`);
        break;
      case 'run.end':
        this.ended = event;
        this.stop();
        break;
    }
  };

  async finish(payload: RunPayload, status: RunStatus, exitCode: number): Promise<number> {
    this.stop();
    const agents = payload.agents ?? [];
    const counts = {
      ok: agents.filter((agent) => agent.status === 'ok').length,
      cached: agents.filter((agent) => agent.status === 'cached').length,
      skipped: agents.filter((agent) => agent.status === 'skipped').length,
      error: agents.filter((agent) => agent.status === 'error').length,
      pending: agents.filter((agent) => agent.status === 'running').length,
    };
    const issues = payload.issues ?? [];
    const partial = status === 'completed' && (exitCode !== 0 || counts.error > 0 || issues.length > 0);
    const [marker, title] = status === 'failed' ? [this.paint('×', 'error'), t('status.failed', {}, this.locale)]
      : status === 'aborted' ? [this.paint('–', 'warning'), t('status.aborted', {}, this.locale)]
      : partial ? [this.paint('!', 'warning'), t('status.partial', {}, this.locale)] : [this.paint('✓', 'success'), t('status.completed', {}, this.locale)];
    const elapsed = this.ended ? `  ${this.paint(duration(this.ended.durationMs, this.locale), 'subtle')}` : '';
    const lines = ['', `${marker}  ${this.paint(title, 'heading')}${elapsed}`];
    if (agents.length) {
      const summary = [plural(counts.ok, 'run.success', {}, this.locale)];
      if (counts.cached) summary.push(t('run.cachedCount', { count: counts.cached }, this.locale));
      if (counts.skipped) summary.push(plural(counts.skipped, 'run.skippedAgent', {}, this.locale));
      if (counts.error) summary.push(plural(counts.error, 'run.errorCount', {}, this.locale));
      if (counts.pending) summary.push(plural(counts.pending, 'run.pendingAgent', {}, this.locale));
      lines.push(`   ${t('run.agents', {}, this.locale)}    ${summary.join('  ·  ')}`);
    }
    const usage = payload.usage ?? this.ended?.usage;
    if (usage) lines.push(`   ${t('run.usage', {}, this.locale)}     ${usageText(usage, this.started?.budget, this.locale)}`);
    if (payload.runId) lines.push(`   ${t('run.run', {}, this.locale)}       ${oneLine(payload.runId)}`);
    const journal = payload.journal ?? this.started?.journal;
    if (journal) {
      lines.push(`   ${t('run.journal', {}, this.locale)}   ${oneLine(journal.path)}`);
      const flag = this.options.journalDir && this.options.journalDir !== '.dw/runs'
        ? ` --journal-dir ${shellArg(this.options.journalDir)}` : '';
      if (payload.runId) lines.push(`   ${t('run.open', {}, this.locale)}    ${this.paint(terminalText(`dw inspect ${shellArg(payload.runId)}${flag}`), 'accent')}`);
    }
    if (payload.error) lines.push('', indent(errorBlock(payload.error, this.paint, this.locale)));
    if (issues.length) {
      lines.push('', heading(this.paint, t('run.branchErrors', {}, this.locale)));
      for (const issue of issues.slice(0, 8)) {
        const where = issue.path ? ` · ${oneLine(issue.path)}` : '';
        lines.push(`  ${issue.combinator} #${issue.index + 1}${where}  ${clip(oneLine(displayMessage(issue.error, this.locale)), 140)}`);
      }
      if (issues.length > 8) lines.push(`  ${plural(issues.length - 8, 'run.moreIssues', {}, this.locale)}`);
    }
    const details = new Set<string>();
    for (const agent of agents) {
      const hint = hintFor(agent.error?.code, this.locale);
      if (agent.error?.code && agent.error.code !== payload.error?.code && hint) details.add(hint);
      if (agent.worktree?.kept) lines.push(`   ${t('run.worktreeKept', {}, this.locale)}  ${oneLine(agent.worktree.path)}`);
    }
    if (details.size) lines.push('', ...Array.from(details, (detail) => `  ${this.paint(detail, 'subtle')}`));
    if (Object.hasOwn(payload, 'result')) lines.push('', heading(this.paint, t('run.result', {}, this.locale)), indent(textBlock(payload.result, this.locale)));
    await this.options.stdout(`${lines.join('\n')}\n`);
    return exitCode;
  }

  private header(event: RunEventOf<'run.start'>): void {
    const executor = event.defaultExecutor === 'fake' ? t('run.simulation', {}, this.locale)
      : oneLine(event.defaultExecutor ?? t('run.automatic', {}, this.locale));
    const model = this.options.model === undefined ? '' : `  ·  ${oneLine(this.options.model)}`;
    const budget = event.budget === null ? '' : `  ·  ${plural(event.budget, 'run.outputBudget', {}, this.locale)}`;
    const resumed = event.journal?.resumed;
    const lines = [
      '',
      `${this.paintLive('DW', 'accent')}  ${heading(this.paintLive, clip(oneLine(event.meta.name), 100))}`,
      `    ${clip(oneLine(event.meta.description), 140)}`,
      `    ${this.paintLive(`${executor}${model}  ·  ${plural(event.concurrency, 'run.maxParallel', {}, this.locale)}${budget}`, 'subtle')}`,
    ];
    if (resumed) {
      lines.push(`    ${plural(resumed.entries, 'run.resumeGeneration', { generation: event.journal?.generation ?? 0 }, this.locale)}`);
      if (resumed.discarded) lines.push(`    ${plural(resumed.discarded.entries, 'run.discarded', {}, this.locale)}`);
    }
    this.line(`${lines.join('\n')}\n`);
  }

  private warn(message: string): void {
    const display = clip(oneLine(message), 180);
    if (this.warnings.has(display)) return;
    if (this.warnings.size === 8) this.line(`  ${this.paintLive('!', 'warning')} ${t('run.moreWarnings', {}, this.locale)}`);
    if (this.warnings.size > 8) return;
    this.warnings.add(display);
    if (this.warnings.size <= 8) this.line(`  ${this.paintLive('!', 'warning')} ${display}`);
  }

  private line(text: string): void {
    this.clearLine();
    this.options.stderr(`${text}\n`);
  }

  private draw(): void {
    const columns = this.options.columns?.();
    if (columns === undefined || columns < 20 || !this.started || this.ended) return;
    const active = Array.from(this.active.values());
    const first = active[0];
    const spent = this.output + active.reduce((sum, agent) => sum + agent.output, 0);
    const budget = this.started.budget;
    const tokens = budget === null
      ? plural(spent, 'run.tokens', {}, this.locale)
      : t('run.tokensBudget', { count: spent, budget }, this.locale);
    const progress = budget && columns >= 68 ? gauge(spent, budget) + ' ' : '';
    const metrics = `${plural(active.length, 'run.active', {}, this.locale)}  ·  ${progress}${tokens}  ·  ${duration(Math.max(0, Date.now() - this.started.ts), this.locale)}`;
    const available = columns - 5;
    const compact = clip(metrics, available);
    const remaining = available - compact.length;
    const detail = first && remaining > 8 ? `  ·  ${clip(first.tool ?? first.label, Math.floor((remaining - 5) / 2))}` : '';
    const frame = frames[this.frame++ % frames.length];
    this.clearLine();
    this.options.stderr(`${this.paintLive(frame ?? '·', budget && spent >= budget ? 'warning' : 'accent')}  ${compact}${detail}`);
    this.painted = true;
  }

  private clearLine(): void {
    if (this.painted) this.options.stderr('\r\u001b[2K');
    this.painted = false;
  }

  private stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.clearLine();
  }
}

function gauge(spent: number, budget: number): string {
  const width = 8;
  const filled = Math.floor(Math.min(1, Math.max(0, spent / budget)) * width);
  return '━'.repeat(filled) + '─'.repeat(width - filled);
}

function usageText(usage: Usage, budget: number | null | undefined, locale: Language): string {
  const output = budget === undefined || budget === null
    ? plural(usage.output, 'run.outputTokens', {}, locale)
    : plural(usage.output, 'run.outputTokensBudget', { budget }, locale);
  const reportedCost = usage.costUsd === undefined ? '' : `  ·  ${cost(usage.costUsd, locale)}`;
  return `${plural(usage.input, 'run.inputTokens', {}, locale)}  ·  ${output}${reportedCost}`;
}

function rerunReason(reason: string, locale: Language): string {
  const key = `run.rerun.${reason}`;
  return hasMessage(key, locale) || hasMessage(key, 'fr') ? t(key as MessageKey, {}, locale) : oneLine(reason);
}

function hintFor(code: string | undefined, locale: Language): string | undefined {
  if (code === undefined) return undefined;
  const key = `hint.${code}`;
  return hasMessage(key, locale) || hasMessage(key, 'fr') ? t(key as MessageKey, {}, locale) : undefined;
}
