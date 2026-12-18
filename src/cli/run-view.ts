import type { RunEvent, RunEventOf, RunStatus } from '../events/types.js';
import type { ScriptIssue } from '../errors.js';
import type { Usage } from '../executor/types.js';
import type { RunResult } from '../run.js';
import { clip, cost, count, duration, heading, indent, oneLine, palette, quantity, shellArg, terminalText, textBlock, type Paint } from './terminal.js';

interface CliError {
  code?: string;
  message: string;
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
}

const hints: Readonly<Record<string, string>> = {
  AGENT_STALLED: 'L’agent n’a plus rien produit sur six tentatives. Vérifie son harnais ou augmente --stall-ms.',
  AUTH: 'Vérifie la connexion au harnais ou les identifiants du fournisseur.',
  BILLING: 'Vérifie les crédits et la facturation du fournisseur.',
  BUDGET_EXCEEDED: 'Relance avec un seuil de jetons de sortie adapté à tes étapes.',
  JOURNAL_NOT_FOUND: 'Vérifie le dossier du journal et l’identifiant avec dw runs.',
  JOURNAL_LOCKED: 'Attends la fin de l’exécution en cours avant de la reprendre.',
  HARNESS: 'Vérifie que le harnais démarre et répond dans ce répertoire.',
  META_MISSING: 'Commence le fichier avec export const meta = { name, description }.',
  MODEL: 'Choisis un modèle disponible dans le harnais sélectionné.',
  NOT_AUTHORIZED: 'Vérifie le harnais et le modèle autorisés par --model ou --permissions.',
  RUN_TIMEOUT: 'Ajuste --timeout-ms ou réduis le nombre d’étapes de ce run.',
  STOP_UNCONFIRMED: 'Inspecte le journal et les effets du run avant toute reprise.',
  USAGE_LIMIT: 'Attends le renouvellement du quota ou sélectionne un autre modèle autorisé.',
};

export function errorBlock(error: CliError, paint: Paint): string {
  const code = error.code ?? '';
  const hint = Object.hasOwn(hints, code) ? hints[code] : undefined;
  return [
    error.code ? paint(oneLine(error.code), 'error') : undefined,
    terminalText(error.message),
    hint ? paint(hint, 'subtle') : undefined,
  ].filter((line) => line !== undefined).join('\n');
}

interface Activity {
  label: string;
  output: number;
  tool?: string;
}

const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

/** A compact live line while agents run, followed by a durable, readable transcript. */
export class RunView {
  private readonly paint: Paint;
  private readonly paintLive: Paint;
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
        const executor = event.call.requestedExecutor === undefined ? oneLine(event.call.executor) : `simulation · ${oneLine(event.call.requestedExecutor)}`;
        const retry = event.rerun ? ` · rejoué (${rerunReason(event.rerun.reason)})` : '';
        this.line(`  ${this.paintLive('→', 'accent')} ${clip(label, 100)}  ${this.paintLive(`${executor}${model}${retry}`, 'subtle')}`);
        break;
      }
      case 'agent.usage': {
        const agent = this.active.get(event.call.callId);
        if (agent) agent.output = event.usage.output;
        break;
      }
      case 'agent.cached':
        this.line(`  ${this.paintLive('↺', 'accent')} ${clip(oneLine(event.call.label), 100)}  ${this.paintLive('repris du journal', 'subtle')}`);
        for (const gap of event.originalPermissionGaps ?? []) this.warn('Lors de l’appel initial · ' + gap.message);
        break;
      case 'agent.end':
      case 'agent.error': {
        this.active.delete(event.call.callId);
        this.output += event.usage.output;
        const failed = event.type === 'agent.error';
        const skipped = !failed && event.status === 'skipped';
        const marker = failed ? this.paintLive('×', 'error') : skipped ? this.paintLive('–', 'warning') : this.paintLive('✓', 'success');
        const detail = failed
          ? ` · ${clip(oneLine(event.error.message), 110)}`
          : skipped ? ' · ignoré' : '';
        this.line(`  ${marker} ${clip(oneLine(event.call.label), 100)}  ${this.paintLive(`${duration(event.durationMs)}${detail}`, failed ? 'error' : 'subtle')}`);
        break;
      }
      case 'agent.activity': {
        const agent = this.active.get(event.call.callId);
        const activity = event.activity;
        if (agent && activity.kind === 'tool-call') agent.tool = oneLine(activity.tool);
        if (agent && activity.kind === 'tool-result') delete agent.tool;
        if (activity.kind === 'notice' && activity.level === 'warning') this.warn(activity.message);
        break;
      }
      case 'permission.gap':
        this.warn(event.message);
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
      ok: agents.filter((a) => a.status === 'ok').length,
      cached: agents.filter((a) => a.status === 'cached').length,
      skipped: agents.filter((a) => a.status === 'skipped').length,
      error: agents.filter((a) => a.status === 'error').length,
      pending: agents.filter((a) => a.status === 'running').length,
    };
    const issues = payload.issues ?? [];
    const partial = status === 'completed' && (exitCode !== 0 || counts.error > 0 || issues.length > 0);
    const [marker, title] = status === 'failed' ? [this.paint('×', 'error'), 'Échec']
      : status === 'aborted' ? [this.paint('–', 'warning'), 'Interrompu']
      : partial ? [this.paint('!', 'warning'), 'Terminé avec erreurs'] : [this.paint('✓', 'success'), 'Terminé'];
    const elapsed = this.ended ? `  ${this.paint(duration(this.ended.durationMs), 'subtle')}` : '';
    const lines = ['', `${marker}  ${this.paint(title, 'heading')}${elapsed}`];
    if (agents.length) {
      const summary = [quantity(counts.ok, 'réussite')];
      if (counts.cached) summary.push(`${count(counts.cached)} en cache`);
      if (counts.skipped) summary.push(quantity(counts.skipped, 'agent ignoré', 'agents ignorés'));
      if (counts.error) summary.push(`${count(counts.error)} en erreur`);
      if (counts.pending) summary.push(quantity(counts.pending, 'agent inachevé', 'agents inachevés'));
      lines.push(`   Agents    ${summary.join('  ·  ')}`);
    }
    const usage = payload.usage ?? this.ended?.usage;
    if (usage) lines.push(`   Usage     ${usageText(usage, this.started?.budget)}`);
    if (payload.runId) lines.push(`   Run       ${oneLine(payload.runId)}`);
    const journal = payload.journal ?? this.started?.journal;
    if (journal) {
      lines.push(`   Journal   ${oneLine(journal.path)}`);
      const flag = this.options.journalDir && this.options.journalDir !== '.dw/runs'
        ? ` --journal-dir ${shellArg(this.options.journalDir)}` : '';
      if (payload.runId) lines.push(`   Ouvrir    ${this.paint(terminalText(`dw inspect ${shellArg(payload.runId)}${flag}`), 'accent')}`);
    }
    if (payload.error) lines.push('', indent(errorBlock(payload.error, this.paint)));
    if (issues.length) {
      lines.push('', heading(this.paint, 'Erreurs de branche'));
      for (const issue of issues.slice(0, 8)) {
        const where = issue.path ? ` · ${oneLine(issue.path)}` : '';
        lines.push(`  ${issue.combinator} #${issue.index + 1}${where}  ${clip(oneLine(issue.error.message), 140)}`);
      }
      if (issues.length > 8) lines.push(`  … ${count(issues.length - 8)} autre(s) dans la sortie --json.`);
    }
    const details = new Set<string>();
    for (const agent of agents) {
      const code = agent.error?.code;
      if (code && code !== payload.error?.code && Object.hasOwn(hints, code)) details.add(hints[code]!);
      if (agent.worktree?.kept) lines.push(`   Worktree conservé  ${oneLine(agent.worktree.path)}`);
    }
    if (details.size) lines.push('', ...Array.from(details, (detail) => `  ${this.paint(detail, 'subtle')}`));
    if (Object.hasOwn(payload, 'result')) lines.push('', heading(this.paint, 'Résultat'), indent(textBlock(payload.result)));
    await this.options.stdout(`${lines.join('\n')}\n`);
    return exitCode;
  }

  private header(event: RunEventOf<'run.start'>): void {
    const executor = event.defaultExecutor === 'fake' ? 'Simulation locale' : oneLine(event.defaultExecutor ?? 'Automatique');
    const model = this.options.model === undefined ? '' : `  ·  ${oneLine(this.options.model)}`;
    const budget = event.budget === null ? '' : `  ·  Seuil ${count(event.budget)} jetons de sortie`;
    const resumed = event.journal?.resumed;
    const lines = [
      '',
      `${this.paintLive('DW', 'accent')}  ${heading(this.paintLive, clip(oneLine(event.meta.name), 100))}`,
      `    ${clip(oneLine(event.meta.description), 140)}`,
      `    ${this.paintLive(`${executor}${model}  ·  Jusqu’à ${quantity(event.concurrency, 'agent')} en parallèle${budget}`, 'subtle')}`,
    ];
    if (resumed) {
      lines.push(`    Reprise #${event.journal?.generation}  ·  ${quantity(resumed.entries, 'résultat disponible', 'résultats disponibles')}`);
      if (resumed.discarded) {
        lines.push(`    ${quantity(resumed.discarded.entries, 'entrée écartée', 'entrées écartées')} après un changement de contexte.`);
      }
    }
    this.line(`${lines.join('\n')}\n`);
  }

  private warn(message: string): void {
    const display = clip(oneLine(message), 180);
    if (this.warnings.has(display)) return;
    if (this.warnings.size === 8) {
      this.line(`  ${this.paintLive('!', 'warning')} Les autres avertissements sont disponibles avec --events.`);
    }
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
    const tokens = budget === null ? `${count(spent)} jetons` : `${count(spent)} / ${count(budget)} jetons`;
    const progress = budget && columns >= 68 ? gauge(spent, budget) + ' ' : '';
    const metrics = `${quantity(active.length, 'actif', 'actifs')}  ·  ${progress}${tokens}  ·  ${duration(Math.max(0, Date.now() - this.started.ts))}`;
    const available = columns - 5;
    const compact = clip(metrics, available);
    const remaining = available - compact.length;
    // Agent text can use double-width glyphs. Reserve two columns per character.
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

function usageText(usage: Usage, budget: number | null | undefined): string {
  const total = budget === undefined || budget === null ? '' : ` / ${count(budget)}`;
  const reportedCost = usage.costUsd === undefined ? '' : `  ·  ${cost(usage.costUsd)}`;
  return `${count(usage.input)} jetons d’entrée  ·  ${count(usage.output)}${total} jetons de sortie${reportedCost}`;
}

function rerunReason(reason: string): string {
  const translations = new Map([
    ['changed', 'appel modifié'], ['input-changed', 'entrée modifiée'], ['new', 'nouvel appel'],
    ['after-writer', 'écriture possible'], ['unfinished', 'appel inachevé'], ['failed', 'échec précédent'],
    ['removed', 'appel supprimé'],
  ]);
  return translations.get(reason) ?? oneLine(reason);
}
