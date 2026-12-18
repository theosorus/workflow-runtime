import type { Language } from '../../i18n.js';
import type { RunInspection } from '../../journal/inspect.js';
import type { WorkflowRunHistoryEntry } from '../history.js';

export type StudioTab = 'workflows' | 'run' | 'history';
export type StudioExecutor = 'fake' | 'opencode' | 'claude-code' | 'codex';
export type RunPane = 'agents' | 'activity' | 'result';
export type FormField = 'script' | 'cwd' | 'model' | 'args' | 'budget' | 'concurrency';

export interface WorkflowChoice {
  path: string;
  label: string;
}

export interface StudioForm {
  script: string;
  cwd: string;
  executor: StudioExecutor;
  model: string;
  args: string;
  budget: string;
  concurrency: string;
  resumeId?: string;
}

export interface StudioEditor {
  field: FormField | 'open' | 'init';
  title: string;
  value: string;
  /** UTF-16 offset into value; editing moves between Unicode characters. */
  cursor: number;
  error?: string;
}

export interface StudioAgent {
  label: string;
  executor: string;
  status: 'running' | 'ok' | 'cached' | 'skipped' | 'error' | 'unfinished';
  output: number;
  model?: string;
  tool?: string;
  detail?: string;
  durationMs?: number;
}

export interface StudioRun {
  title: string;
  id?: string;
  phase?: string;
  executor: StudioExecutor;
  state: 'running' | 'stopping' | 'completed' | 'partial' | 'failed' | 'aborted';
  startedAt: number;
  durationMs?: number;
  budget: number | null;
  output: number;
  input: number;
  costUsd?: number;
  agents: StudioAgent[];
  activity: string[];
  result?: unknown;
  error?: string;
  demo: boolean;
}

export interface StudioState {
  tab: StudioTab;
  locale?: Language;
  cwd: string;
  workflows: WorkflowChoice[];
  workflowIndex: number;
  workflowOffset: number;
  workflowsLoading: boolean;
  form?: StudioForm;
  editor?: StudioEditor;
  run?: StudioRun;
  runPane: RunPane;
  agentIndex: number;
  history: WorkflowRunHistoryEntry[];
  historyIndex: number;
  historyOffset: number;
  historyLoading: boolean;
  inspection?: RunInspection;
  inspecting: boolean;
  /** Vertical offset in the right-hand document, activity or result. */
  detailOffset: number;
  /** Wall-clock time represented by this frame. */
  now: number;
  focus?: string;
  notice?: { text: string; error?: boolean };
}

export interface Hit {
  row: number;
  /** Inclusive 1-based columns. */
  start: number;
  end: number;
  action: string;
}

export interface StudioFrame {
  text: string;
  hits: Hit[];
  actions: string[];
  /** Maximum useful vertical offset in the active main document. */
  maxDetailOffset?: number;
  /** Visible history list, with inclusive 1-based terminal coordinates. */
  historyList?: { top: number; bottom: number; left: number; right: number };
}
