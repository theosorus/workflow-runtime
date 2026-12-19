import { stat } from 'node:fs/promises';
import { basename, isAbsolute, relative, resolve } from 'node:path';
import { WorkflowError, errorInfo } from '../../errors.js';
import { currentLocale, displayMessage, t, withLocale, type Language, type MessageKey } from '../../i18n.js';
import { inspectWorkflowRun } from '../../journal/inspect.js';
import { listWorkflowRuns } from '../history.js';
import { checkScript, writeStarter } from '../onboarding.js';
import { defaultForm, insertText, moveCursor, runCommand } from './form.js';
import { StudioRunFeed } from './run.js';
import { TerminalSession, type TerminalClose, type TerminalEvent, type TerminalInput, type TerminalKey, type TerminalOutput } from './terminal.js';
import type { FormField, RunPane, StudioEditor, StudioExecutor, StudioForm, StudioFrame, StudioState, StudioTab } from './types.js';
import { renderStudio } from './view.js';
import { findWorkflows } from './workflows.js';

interface StudioOptions {
  cwd: string;
  input: TerminalInput;
  output: TerminalOutput;
  color: boolean;
  mouse: boolean;
  locale?: Language;
  signal?: AbortSignal;
  execute: (argv: string[], io: { stdout: (text: string) => void; stderr: (text: string) => void }, signal: AbortSignal) => Promise<number>;
}

const fields: Record<FormField, MessageKey> = {
  script: 'studio.field.script',
  cwd: 'studio.field.cwd',
  model: 'studio.field.model',
  args: 'studio.field.args',
  budget: 'studio.field.budget',
  concurrency: 'studio.field.concurrency',
};
const executors: readonly StudioExecutor[] = ['fake', 'opencode', 'claude-code', 'codex'];
const panes: readonly RunPane[] = ['agents', 'activity', 'result'];
const tabs: readonly StudioTab[] = ['workflows', 'run', 'history'];

export async function startStudio(options: StudioOptions): Promise<number> {
  const cwd = resolve(options.cwd);
  const locale = options.locale ?? currentLocale();
  return withLocale(locale, async () => {
    const directory = await stat(cwd).catch(() => undefined);
    if (!directory?.isDirectory()) {
      throw new WorkflowError('WORKFLOW_NOT_FOUND', `Le dossier ${cwd} est introuvable.`, {
        messageKey: 'studio.error.directoryMissing',
        params: { path: cwd },
      });
    }
    return new Studio({ ...options, cwd, locale }).open();
  });
}

class Studio {
  private readonly terminal: TerminalSession;
  private readonly state: StudioState;
  private readonly journalDir: string;
  private readonly launches = new Map<string, StudioForm>();
  private readonly opened = new Map<string, { path: string; label: string }>();
  private frame: StudioFrame = { text: '', hits: [], actions: [] };
  private closed = false;
  private terminalError = false;
  private closeWait!: () => void;
  private liveDraw: NodeJS.Timeout | undefined;
  private ticker: NodeJS.Timeout | undefined;
  private controller: AbortController | undefined;
  private runTask: Promise<void> | undefined;
  private editorBusy = false;
  private discovery = 0;
  private historyRequest = 0;
  private inspectionRequest = 0;

  constructor(private readonly options: StudioOptions) {
    this.journalDir = resolve(options.cwd, '.dw/runs');
    this.state = {
      tab: 'workflows', ...(options.locale === undefined ? {} : { locale: options.locale }), cwd: options.cwd, workflows: [], workflowIndex: 0, workflowOffset: 0, workflowsLoading: true,
      runPane: 'agents', agentIndex: 0, history: [], historyIndex: 0, historyOffset: 0, historyLoading: false,
      inspecting: false, detailOffset: 0, now: Date.now(),
    };
    this.terminal = new TerminalSession({
      input: options.input, output: options.output, mouse: options.mouse,
      onInput: (event) => this.input(event),
      onResize: () => this.draw(),
      onClose: (close) => this.close(close),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  }

  async open(): Promise<number> {
    const closed = new Promise<void>((resolveClose) => { this.closeWait = resolveClose; });
    try {
      this.terminal.start();
      if (!this.closed) {
        this.draw();
        void this.loadWorkflows();
      }
      await closed;
    } finally {
      this.terminal.close();
      if (this.ticker) clearInterval(this.ticker);
      if (this.liveDraw) clearTimeout(this.liveDraw);
      this.controller?.abort(130);
      await this.runTask;
    }
    return this.terminalError ? 1 : 0;
  }

  private close(result: TerminalClose): void {
    this.closed = true;
    this.terminalError = result.reason === 'error';
    this.closeWait();
  }

  private draw(): void {
    if (this.closed) return;
    this.state.now = Date.now();
    const frame = renderStudio(this.state, this.terminal.size, this.options.color);
    this.terminal.draw(frame.text, () => { this.frame = frame; });
  }

  private drawSoon(): void {
    if (this.closed || this.liveDraw) return;
    this.liveDraw = setTimeout(() => {
      this.liveDraw = undefined;
      this.draw();
    }, 32).unref();
  }

  private notice(text: string, error = false): void {
    this.state.notice = { text, error };
    this.draw();
  }

  private input(event: TerminalEvent): void {
    if (this.closed) return;
    if (event.type === 'mouse') {
      if (event.action === 'click') {
        const hit = this.frame.hits.find(({ row, start, end }) => row === event.row && start <= event.column && end >= event.column);
        if (hit) this.activate(hit.action);
      } else if (!this.state.editor) {
        const delta = event.action === 'wheel-up' ? -3 : 3;
        const list = this.frame.historyList;
        const onHistoryList = list && event.row >= list.top && event.row <= list.bottom
          && event.column >= list.left && event.column <= list.right;
        if (!this.state.form && (this.state.tab === 'workflows' || onHistoryList)) {
          this.scrollList(delta);
        } else if (this.selectingAgent() && this.frame.hits.some((hit) => hit.action.startsWith('agent:')
          && hit.row === event.row && event.column <= hit.end)) {
          this.chooseAgent(this.state.agentIndex + delta);
        } else {
          this.scrollDetail(delta);
        }
        this.draw();
      }
      return;
    }
    if (event.type === 'text') {
      if (this.state.editor && !this.editorBusy) {
        insertText(this.state.editor, event.text);
        this.draw();
      } else if (!event.paste) this.shortcut(event.text);
      return;
    }
    this.key(event.key);
  }

  private key(key: TerminalKey): void {
    const editor = this.state.editor;
    if (key === 'ctrl-c' || key === 'ctrl-d') {
      if (editor) this.activate('edit:cancel');
      else if (this.controller) this.activate('cancel');
      else this.activate('quit');
      return;
    }
    if (editor) {
      if (key === 'escape') this.activate('edit:cancel');
      else if (key === 'enter') this.activate('edit:apply');
      else if (!this.editorBusy && (key === 'left' || key === 'right' || key === 'home' || key === 'end' || key === 'backspace')) {
        moveCursor(editor, key);
        this.draw();
      }
      return;
    }
    if (key === 'tab' || key === 'shift-tab') {
      const actions = this.frame.actions;
      if (!actions.length) return;
      const index = actions.indexOf(this.state.focus ?? '');
      const next = index < 0 ? (key === 'tab' ? 0 : actions.length - 1)
        : (index + (key === 'tab' ? 1 : -1) + actions.length) % actions.length;
      this.state.focus = actions[next]!;
    } else if (key === 'enter') {
      const focused = this.state.focus;
      const action = focused && this.frame.actions.includes(focused) ? focused : this.frame.actions[0];
      if (action) this.activate(action);
      return;
    } else if (key === 'escape') {
      this.activate(this.state.form ? 'back' : 'tab:workflows');
      return;
    } else if (key === 'up' || key === 'down') {
      const delta = key === 'up' ? -1 : 1;
      if (!this.state.form && this.state.tab === 'workflows') this.chooseWorkflow(this.state.workflowIndex + delta);
      else if (!this.state.form && this.state.tab === 'history') this.chooseHistory(this.state.historyIndex + delta);
      else if (this.selectingAgent()) this.chooseAgent(this.state.agentIndex + delta);
      else this.scrollDetail(delta);
    } else if (key === 'page-up' || key === 'page-down') {
      this.scrollDetail((key === 'page-up' ? -1 : 1) * Math.max(4, this.terminal.size.rows - 10));
    } else if (key === 'home' || key === 'end') {
      this.state.detailOffset = key === 'home' ? 0 : this.frame.maxDetailOffset ?? 0;
    }
    this.draw();
  }

  private shortcut(text: string): void {
    switch (text.toLowerCase()) {
      case '1': this.activate('tab:workflows'); break;
      case '2': this.activate('tab:run'); break;
      case '3': this.activate('tab:history'); break;
      case 'd': this.activate('demo'); break;
      case 'o': this.activate('open'); break;
      case 'n': this.activate('init'); break;
      case 'r': this.activate('refresh'); break;
      case 'q': this.activate('quit'); break;
    }
  }

  private activate(action: string): void {
    if (this.state.editor && action !== 'edit:apply' && action !== 'edit:cancel') return;
    this.state.focus = action;
    delete this.state.notice;
    const [group, value] = action.split(':');
    if (group === 'tab' && tabs.includes(value as StudioTab)) {
      this.selectTab(value as StudioTab);
    } else if (group === 'workflow') {
      this.chooseWorkflow(Number(value));
    } else if (group === 'history') {
      this.chooseHistory(Number(value));
    } else if (group === 'pane' && panes.includes(value as RunPane)) {
      this.state.runPane = value as RunPane;
      this.state.detailOffset = 0;
    } else if (group === 'agent') {
      this.chooseAgent(Number(value));
    } else if (group === 'executor' && this.state.form && executors.includes(value as StudioExecutor)) {
      this.state.form.executor = value as StudioExecutor;
      this.state.form.model = '';
    } else if (action === 'edit:apply') {
      void this.submitEditor();
    } else if (action === 'edit:cancel') {
      delete this.state.editor;
    } else if (group === 'edit' && this.state.form && value && Object.hasOwn(fields, value)) {
      const field = value as FormField;
      this.edit(field, t(fields[field]), this.state.form[field]);
    } else {
      this.command(action);
    }
    this.draw();
  }

  private command(action: string): void {
    switch (action) {
      case 'quit':
        if (this.controller) this.notice(t('studio.error.stopBeforeQuit'));
        else this.terminal.close();
        break;
      case 'cancel':
        if (this.controller && !this.controller.signal.aborted) {
          if (this.state.run) this.state.run.state = 'stopping';
          this.controller.abort(130);
        }
        break;
      case 'refresh':
        if (this.state.tab === 'history') void this.loadHistory();
        else if (this.state.tab === 'workflows') void this.loadWorkflows();
        break;
      case 'open': this.edit('open', t('studio.error.openScript'), ''); break;
      case 'init': this.edit('init', t('studio.error.createWorkflow'), 'workflow.js'); break;
      case 'configure': {
        const workflow = this.state.workflows[this.state.workflowIndex];
        if (workflow) this.configure(defaultForm(this.options.cwd, workflow.path));
        break;
      }
      case 'resume': this.resume(); break;
      case 'inspect-run': {
        const runId = this.state.run?.id;
        if (!runId) break;
        delete this.state.form;
        this.state.tab = 'history';
        this.state.detailOffset = 0;
        void this.loadHistory(runId);
        break;
      }
      case 'back':
        delete this.state.form;
        this.state.detailOffset = 0;
        break;
      case 'demo': this.launch(); break;
      case 'launch':
        if (this.state.form) this.launch(this.state.form);
        break;
      case 'scroll:up': this.scrollDetail(-1); break;
      case 'scroll:down': this.scrollDetail(1); break;
    }
  }

  private edit(field: StudioEditor['field'], title: string, value: string): void {
    this.state.editor = { field, title, value, cursor: value.length };
  }

  private async submitEditor(): Promise<void> {
    const editor = this.state.editor;
    if (!editor || this.editorBusy) return;
    if (editor.field !== 'open' && editor.field !== 'init') {
      if (this.state.form) this.state.form[editor.field] = editor.value;
      delete this.state.editor;
      return;
    }
    const value = editor.value.trim();
    if (!value) {
      editor.error = t('studio.error.pathRequired');
      this.draw();
      return;
    }
    this.editorBusy = true;
    try {
      const absolute = resolve(this.options.cwd, value);
      if (editor.field === 'init') await writeStarter(absolute, currentLocale());
      const meta = await checkScript(absolute, currentLocale());
      if (this.closed || this.state.editor !== editor) return;
      const path = isAbsolute(value) ? absolute : relative(this.options.cwd, absolute);
      const workflow = { path, label: meta.name };
      this.opened.set(absolute, workflow);
      const index = this.state.workflows.findIndex((item) => resolve(this.options.cwd, item.path) === absolute);
      if (index < 0) this.state.workflows.unshift(workflow);
      else this.state.workflows[index] = workflow;
      this.chooseWorkflow(Math.max(0, index));
      delete this.state.editor;
      this.state.tab = 'workflows';
      this.configure(defaultForm(this.options.cwd, path));
    } catch (error) {
      if (this.state.editor === editor) {
        const info = errorInfo(error);
        editor.error = info.code === 'EEXIST' ? t('studio.error.fileExists') : displayMessage(info);
      }
    } finally {
      this.editorBusy = false;
      this.draw();
    }
  }

  private configure(form: StudioForm): void {
    this.state.form = form;
    this.state.detailOffset = 0;
    this.state.focus = 'launch';
  }

  private selectTab(tab: StudioTab): void {
    if (tab === this.state.tab && !this.state.form) return;
    delete this.state.form;
    this.state.tab = tab;
    this.state.detailOffset = 0;
    if (tab === 'history') void this.loadHistory();
  }

  private launch(form?: StudioForm): void {
    if (this.controller) {
      this.notice(t('studio.error.alreadyRunning'), true);
      return;
    }
    let command: string[];
    try {
      command = form ? runCommand(form, this.options.cwd, this.journalDir) : ['demo', '--events'];
    } catch (error) {
      this.notice(displayMessage(errorInfo(error)), true);
      return;
    }
    const run = {
      title: form ? basename(form.script) : t('studio.error.demoTitle'), executor: form?.executor ?? 'fake',
      state: 'running' as const, startedAt: Date.now(),
      budget: form?.budget.trim() ? Number(form.budget) : null,
      agents: [], activity: [], output: 0, input: 0, demo: !form,
    };
    const feed = new StudioRunFeed(run);
    this.state.run = feed.run;
    this.state.tab = 'run';
    this.state.runPane = 'agents';
    this.state.detailOffset = 0;
    this.state.agentIndex = 0;
    delete this.state.form;
    this.state.focus = 'pane:agents';
    const controller = new AbortController();
    this.controller = controller;
    this.ticker = setInterval(() => this.drawSoon(), 1000).unref();
    this.runTask = this.consume(command, feed, controller, form);
  }

  private async consume(command: string[], feed: StudioRunFeed, controller: AbortController, form?: StudioForm): Promise<void> {
    try {
      await this.options.execute([...command, '--lang', this.options.locale ?? currentLocale()], {
        stdout: (line) => { feed.receive(line); this.drawSoon(); },
        stderr: (text) => { feed.log(text); this.drawSoon(); },
      }, controller.signal);
      if (!feed.receivedResult) {
        feed.run.state = controller.signal.aborted ? 'aborted' : 'failed';
        feed.run.error = feed.run.activity.at(-1) ?? t('studio.error.noRuntimeResult');
      }
    } catch (error) {
      feed.run.state = controller.signal.aborted ? 'aborted' : 'failed';
      feed.run.error = displayMessage(errorInfo(error));
    } finally {
      if (this.ticker) clearInterval(this.ticker);
      this.ticker = undefined;
      this.controller = undefined;
      if (form && feed.run.id) {
        this.launches.set(feed.run.id, { ...form });
        if (this.launches.size > 100) this.launches.delete(this.launches.keys().next().value!);
      }
      if (this.state.tab === 'run' && (Object.hasOwn(feed.run, 'result') || feed.run.error)) {
        this.state.runPane = 'result';
        this.state.detailOffset = 0;
        this.state.focus = 'pane:result';
      }
      if (!this.closed && this.state.tab === 'history') void this.loadHistory();
      this.drawSoon();
    }
  }

  private resume(): void {
    const entry = this.state.history[this.state.historyIndex];
    if (!entry || 'error' in entry || entry.status === 'unconfirmed') return;
    const previous = this.launches.get(entry.runId);
    this.configure({ ...(previous ?? defaultForm(this.options.cwd, '')), resumeId: entry.runId });
    if (!previous) this.notice(t('studio.error.resumeDetails'));
  }

  private async loadWorkflows(): Promise<void> {
    const request = ++this.discovery;
    const selected = this.state.workflows[this.state.workflowIndex]?.path;
    this.state.workflowsLoading = true;
    this.drawSoon();
    try {
      const files = await findWorkflows(this.options.cwd);
      if (this.closed || request !== this.discovery) return;
      const available = new Set(files.map((file) => resolve(this.options.cwd, file.path)));
      // Keep manually opened scripts even when they are outside automatic discovery.
      const manual = [...this.opened].filter(([absolute]) => !available.has(absolute)).map(([, file]) => file);
      const visible = files.map((file) => this.opened.get(resolve(this.options.cwd, file.path)) ?? file);
      this.state.workflows = [...manual, ...visible];
      this.chooseWorkflow(Math.max(0, this.state.workflows.findIndex((file) => file.path === selected)));
    } catch (error) {
      if (!this.closed && request === this.discovery) this.notice(displayMessage(errorInfo(error)), true);
    } finally {
      if (request === this.discovery) this.state.workflowsLoading = false;
      this.drawSoon();
    }
  }

  private async loadHistory(runId?: string): Promise<void> {
    const request = ++this.historyRequest;
    const selected = runId ?? this.state.history[this.state.historyIndex]?.runId;
    this.state.historyLoading = true;
    this.drawSoon();
    try {
      const entries = await listWorkflowRuns(this.journalDir, 40, currentLocale());
      if (this.closed || request !== this.historyRequest) return;
      this.state.history = entries;
      this.chooseHistory(Math.max(0, entries.findIndex((entry) => entry.runId === selected)), true);
    } catch (error) {
      if (!this.closed && request === this.historyRequest) this.notice(displayMessage(errorInfo(error)), true);
    } finally {
      if (request === this.historyRequest) this.state.historyLoading = false;
      this.drawSoon();
    }
  }

  private chooseWorkflow(index: number): void {
    const selected = clamp(index, this.state.workflows.length - 1);
    this.state.workflowIndex = selected;
    const action = `workflow:${selected}`;
    if (!this.frame.actions.includes(action)) this.state.workflowOffset = selected;
    this.state.focus = action;
  }

  private selectingAgent(): boolean {
    return this.state.tab === 'run' && this.state.runPane === 'agents' && (this.state.run?.agents.length ?? 0) > 0;
  }

  private chooseAgent(index: number): void {
    this.state.agentIndex = clamp(index, (this.state.run?.agents.length ?? 0) - 1);
    this.state.detailOffset = 0;
    this.state.focus = `agent:${this.state.agentIndex}`;
  }

  private chooseHistory(index: number, reload = false): void {
    const selected = clamp(index, this.state.history.length - 1);
    const entry = this.state.history[selected];
    const previous = this.state.historyIndex;
    this.state.historyIndex = selected;
    const action = `history:${selected}`;
    if (!this.frame.actions.includes(action)) this.state.historyOffset = selected;
    this.state.focus = action;
    if (selected !== previous || reload || (!this.state.inspection && !this.state.inspecting)) {
      void this.inspect(entry && !('error' in entry) ? entry.runId : undefined);
    }
  }

  private async inspect(runId?: string): Promise<void> {
    const request = ++this.inspectionRequest;
    delete this.state.inspection;
    this.state.detailOffset = 0;
    this.state.inspecting = runId !== undefined;
    if (!runId) return;
    try {
      const inspection = await inspectWorkflowRun({ journalDir: this.journalDir, runId, includeResults: true, locale: currentLocale() });
      if (!this.closed && request === this.inspectionRequest) this.state.inspection = inspection;
    } catch (error) {
      if (!this.closed && request === this.inspectionRequest) this.notice(displayMessage(errorInfo(error)), true);
    } finally {
      if (request === this.inspectionRequest) this.state.inspecting = false;
      this.drawSoon();
    }
  }

  private scrollList(delta: number): void {
    const state = this.state;
    if (state.tab === 'workflows') state.workflowOffset = clamp(state.workflowOffset + delta, state.workflows.length - 1);
    else if (state.tab === 'history') state.historyOffset = clamp(state.historyOffset + delta, state.history.length - 1);
  }

  private scrollDetail(delta: number): void {
    this.state.detailOffset = clamp(this.state.detailOffset + delta, this.frame.maxDetailOffset ?? 0);
  }
}

function clamp(value: number, maximum: number): number {
  return Math.max(0, Math.min(maximum, value));
}
