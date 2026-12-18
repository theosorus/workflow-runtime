import { currentLocale, displayMessage, plural, t, withLocale, type MessageKey } from '../../i18n.js';
import { cost, count, dateTime, duration, oneLine, terminalText, textBlock } from '../terminal.js';
import type { WorkflowRunHistoryEntry } from '../history.js';
import type { FormField, Hit, StudioAgent, StudioExecutor, StudioFrame, StudioRun, StudioState } from './types.js';

const styles = {
  brand: '1;38;5;117',
  heading: '1',
  subtle: '2',
  line: '38;5;242',
  accent: '38;5;81',
  success: '38;5;78',
  warning: '38;5;221',
  error: '38;5;210',
  button: '38;5;153;48;5;235',
  selected: '1;38;5;231;48;5;24',
  primary: '1;38;5;231;48;5;25',
  focus: '1;7;38;5;117',
} as const;

type Style = keyof typeof styles;
interface Segment {
  text: string;
  style?: Style;
  action?: string;
  selected?: boolean;
}
type Row = Segment[];
interface Page {
  rows: Row[];
  maxDetailOffset?: number;
  historyList?: StudioFrame['historyList'];
}

const historyStates = {
  completed: ['✓', 'status.completed', 'success'],
  failed: ['×', 'status.failed', 'error'],
  aborted: ['–', 'status.aborted', 'warning'],
  incomplete: ['·', 'status.incomplete', 'subtle'],
  unconfirmed: ['!', 'status.unconfirmed', 'warning'],
  corrupt: ['×', 'status.corrupt', 'error'],
  unreadable: ['×', 'status.unreadable', 'error'],
} as const satisfies Record<WorkflowRunHistoryEntry['status'], readonly [string, MessageKey, Style]>;

const runStates = {
  running: ['●', 'status.running', 'accent'],
  stopping: ['…', 'status.stopping', 'warning'],
  completed: ['✓', 'status.completed', 'success'],
  partial: ['!', 'status.partial', 'warning'],
  failed: ['×', 'status.failed', 'error'],
  aborted: ['–', 'status.aborted', 'warning'],
} as const satisfies Record<StudioRun['state'], readonly [string, MessageKey, Style]>;

const agentStates = {
  running: ['●', 'status.running', 'accent'],
  ok: ['✓', 'status.ok', 'success'],
  cached: ['↺', 'status.cached', 'accent'],
  skipped: ['–', 'status.skipped', 'subtle'],
  error: ['×', 'status.error', 'error'],
  unfinished: ['!', 'status.unfinished', 'warning'],
} as const satisfies Record<StudioAgent['status'], readonly [string, MessageKey, Style]>;

function historyState(status: keyof typeof historyStates): readonly [string, string, Style] {
  const [mark, key, tone] = historyStates[status];
  return [mark, t(key), tone];
}

function runState(status: keyof typeof runStates): readonly [string, string, Style] {
  const [mark, key, tone] = runStates[status];
  return [mark, t(key), tone];
}

function agentState(status: keyof typeof agentStates): readonly [string, string, Style] {
  const [mark, key, tone] = agentStates[status];
  return [mark, t(key), tone];
}

const executorNames = { opencode: 'OpenCode', 'claude-code': 'Claude Code', codex: 'Codex' } as const;
const executorIds = ['fake', 'opencode', 'claude-code', 'codex'] as const;

function executorName(id: StudioExecutor): string {
  return id === 'fake' ? t('studio.simulation') : executorNames[id];
}

const gap = plain(' ');

/** A complete screen with geometry for the controls drawn in this frame. */
export function renderStudio(state: StudioState, size: { columns: number; rows: number }, color: boolean): StudioFrame {
  return withLocale(state.locale ?? currentLocale(), () => renderStudioLocalized(state, size, color));
}

function renderStudioLocalized(state: StudioState, size: { columns: number; rows: number }, color: boolean): StudioFrame {
  const columns = finiteSize(size.columns);
  const height = finiteSize(size.rows);
  if (columns === 0 || height === 0) return { text: '', hits: [], actions: [] };
  const margin = columns >= 44 ? 2 : 0;
  const width = columns - 2 * margin;
  if (width < 23 || height < 8) {
    return draw([[plain('dw studio', 'brand')], [plain(t('studio.resize'))], [button(t('studio.quit'), 'quit')]], columns, height, 0, state.focus, color);
  }

  const header = studioHeader(state, width);
  const footer = state.editor ? [] : studioFooter(state, width);
  const bodyHeight = height - header.length - footer.length;
  const page = state.editor ? editorPage(state.editor, width, bodyHeight)
    : state.form ? formPage(state, width, bodyHeight)
    : state.tab === 'workflows' ? workflowsPage(state, width, bodyHeight)
    : state.tab === 'history' ? historyPage(state, width, bodyHeight)
    : runPage(state, width, bodyHeight);
  const rows = [...header, ...fill(page.rows, bodyHeight), ...footer];
  const list = page.historyList;
  return {
    ...draw(rows, width, height, margin, state.focus, color),
    ...(page.maxDetailOffset === undefined ? {} : { maxDetailOffset: page.maxDetailOffset }),
    ...(list === undefined ? {} : { historyList: {
      top: list.top + header.length, bottom: list.bottom + header.length,
      left: list.left + margin, right: list.right + margin,
    } }),
  };
}

function studioHeader(state: StudioState, width: number): Row[] {
  const brand = plain('▰  dw studio', 'brand');
  const divider = [plain('─'.repeat(width), 'line')];
  if (state.editor) return [[brand], divider];
  const tabs = controls(
    button(width < 31 ? t('studio.scripts') : t('studio.workflows'), 'tab:workflows', state.tab === 'workflows' && !state.form),
    button(t('studio.run'), 'tab:run', state.tab === 'run' && !state.form),
    button(width < 31 ? t('studio.runs') : t('studio.history'), 'tab:history', state.tab === 'history' && !state.form),
  );
  if (width < 53) return [[brand], tabs, divider];
  return [[brand, plain('   '), ...tabs], divider];
}

function studioFooter(state: StudioState, width: number): Row[] {
  const quit = button(t('studio.quit'), 'quit');
  const hint = state.notice
    ? plain(oneLine(state.notice.text), state.notice.error ? 'error' : 'accent')
    : plain(t(width >= 66 ? 'studio.navigateOpen' : 'studio.navigate'), 'subtle');
  return [[plain('─'.repeat(width), 'line')], apart([hint], [quit], width)];
}

function workflowsPage(state: StudioState, width: number, height: number): Page {
  const commands = pack([
    button(t('studio.open'), 'open'),
    button(t('studio.create'), 'init'),
    button(t('studio.demo'), 'demo', false, true),
    button(t('studio.refresh'), 'refresh'),
  ], width);
  const area = Math.max(0, height - commands.length - 1);
  const selected = state.workflows[state.workflowIndex];
  const layout = panels(width, area);
  const list = listRows(
    state.workflows,
    state.workflowOffset,
    layout.leftHeight,
    t('studio.javascriptScripts'),
    state.workflowsLoading ? t('studio.searchingScripts') : t('studio.noScripts'),
    (workflow, index) => button(oneLine(workflow.label || workflow.path), `workflow:${index}`, index === state.workflowIndex),
    layout.leftWidth,
    state.workflowsLoading,
  );
  const detail = selected
    ? [
      [plain(t('studio.selectedScript'), 'subtle')],
      [plain(oneLine(selected.label), 'heading')],
      [button(t('studio.prepareRun'), 'configure', false, true)],
      ...wrappedRows(selected.path, layout.rightWidth, 'subtle'),
    ]
    : [
      [plain(t('studio.currentFolder'), 'subtle')],
      ...wrappedRows(state.cwd, layout.rightWidth, 'heading'),
      [],
      ...wrappedRows(t('studio.openOrCreate'), layout.rightWidth),
    ];
  return { rows: [...commands, [], ...combine(layout, list, detail)] };
}

function formPage(state: StudioState, width: number, height: number): Page {
  const form = state.form!;
  const head = apart(
    [plain(form.resumeId ? t('studio.resumeRun') : t('studio.prepareRun'), 'heading')],
    [button(t('studio.back'), 'back')],
    width,
  );
  const launch = [button(form.executor === 'fake' ? t('studio.startSimulation') : t('studio.launchReal'), 'launch', false, true)];
  const inputs: Array<[FormField, string, string]> = [
    ['script', t('studio.script'), form.script || t('studio.choose')],
    ['cwd', t('studio.folder'), form.cwd || t('studio.currentFolder')],
    ['model', t('studio.model'), form.executor === 'fake' ? t('studio.simulation') : form.model || t('studio.harnessSettings')],
    ['args', t('studio.arguments'), form.args.trim() ? t('studio.provided') : t('studio.none')],
    ['budget', t('studio.outputBudget'), form.budget.trim() ? plural(Number(form.budget), 'studio.tokens') : t('studio.unlimited')],
    ['concurrency', t('studio.concurrency'), form.concurrency || t('studio.automatic')],
  ];
  const document = [
    ...(form.resumeId ? [[plain(oneLine(form.resumeId), 'subtle')], []] : []),
    [plain(t('studio.harness'), 'heading')],
    ...pack(executorIds.map((id) => button(executorName(id), `executor:${id}`, form.executor === id)), width),
    [],
    ...inputs.map(([field, label, value]) => [
      plain(label.padEnd(14), 'subtle'),
      ...(field === 'model' && form.executor === 'fake' ? [plain(value)] : [button(oneLine(value), `edit:${field}`)]),
    ]),
  ];
  const detail = scrollDocument(document, width, Math.max(0, height - 3), state.detailOffset);
  return { rows: [head, [], ...detail.rows, launch], maxDetailOffset: detail.maxDetailOffset };
}

function editorPage(editor: NonNullable<StudioState['editor']>, width: number, height: number): Page {
  const inputWidth = Math.max(1, width - 2);
  const before = editableText(editor.value.slice(0, editor.cursor));
  const after = editableText(editor.value.slice(editor.cursor));
  const prefix = tail(before, inputWidth - 1);
  const suffix = truncate(after, inputWidth - columnsOf(prefix) - 1);
  const buttons = pack([button(t('studio.apply'), 'edit:apply', false, true), button(t('studio.cancel'), 'edit:cancel')], width);
  return {
    rows: [
      [plain(oneLine(editor.title), 'heading')],
      [plain(`${prefix}▏${suffix}`, 'selected')],
      ...(editor.error ? wrappedRows(editor.error, width, 'error').slice(0, Math.max(0, height - buttons.length - 3)) : []),
      [],
      ...buttons,
    ],
  };
}

function historyPage(state: StudioState, width: number, height: number): Page {
  const commands = apart([plain(t('studio.savedRuns'), 'heading')], [button(t('studio.refresh'), 'refresh')], width);
  const layout = panels(width, Math.max(0, height - 2));
  const current = state.history[state.historyIndex];
  const selection = listRows(
    state.history,
    state.historyOffset,
    layout.leftHeight,
    t('studio.journals'),
    state.historyLoading ? t('studio.loadingHistory') : t('studio.noHistory'),
    (entry, index) => {
      const [mark, status, tone] = historyState(entry.status);
      return button(`${mark} ${oneLine('workflow' in entry ? entry.workflow ?? entry.runId : entry.runId)} · ${status}`, `history:${index}`, index === state.historyIndex, false, tone);
    },
    layout.leftWidth,
    state.historyLoading,
  );
  const heading: Row[] = current ? [
    [plain(oneLine(current.runId), 'heading')],
    ...(current.status === 'unconfirmed' ? [[plain(t('studio.unconfirmedRequired'), 'warning')]]
      : 'error' in current ? [[plain(historyState(current.status)[1], 'error')]]
      : [[button(t('studio.resume'), 'resume', false, true)]]),
  ] : [];
  const document = historyDocument(state, layout.rightWidth);
  const detail = scrollDocument(document, layout.rightWidth, Math.max(0, layout.rightHeight - heading.length), state.detailOffset);
  return {
    rows: [commands, [], ...combine(layout, selection, [...heading, ...detail.rows])],
    maxDetailOffset: detail.maxDetailOffset,
    ...(layout.leftHeight > 0 ? { historyList: { top: 3, bottom: 2 + layout.leftHeight, left: 1, right: layout.leftWidth } } : {}),
  };
}

function historyDocument(state: StudioState, width: number): Row[] {
  const current = state.history[state.historyIndex];
  if (!current) return [[plain(state.historyLoading ? t('studio.loading') : t('studio.noRunToOpen'), 'subtle')]];
  if ('error' in current) return wrappedRows(current.diagnostic ? displayMessage(current.diagnostic) : current.error, width, 'error');
  const date = Number.isFinite(current.updatedAt) && Math.abs(current.updatedAt) <= 8.64e15
    ? dateTime(current.updatedAt) : t('format.unknownDate');
  const result: Row[] = [
    [plain(`${historyState(current.status)[1]}  ·  ${date}`, 'subtle')],
    [plain(`${plural(current.started, 'history.started')}  ·  ${plural(current.reused, 'history.reused')}`)],
  ];
  if (state.inspecting) return [...result, [plain(t('studio.readingJournal'), 'subtle')]];
  const snapshot = state.inspection?.runId === current.runId ? state.inspection : undefined;
  if (!snapshot) return result;
  if (snapshot.incompleteTail) result.push([plain(t('studio.incompleteLast'), 'warning')]);
  if (current.unfinishedWriters > 0) result.push([plain(plural(current.unfinishedWriters, 'history.unfinishedWriters'), 'warning')]);
  result.push([], [plain(t('studio.generations'), 'heading')]);
  for (const generation of snapshot.generations) {
    const [mark, status, tone] = historyState(generation.unconfirmed ? 'unconfirmed' : generation.status ?? 'incomplete');
    result.push([plain(`${mark} #${generation.generation} · ${status} · ${plural(generation.started, 'history.started')} · ${plural(generation.reused, 'history.reused')}`, tone)]);
  }
  result.push([], [plain(t('studio.savedCalls'), 'heading')]);
  if (snapshot.replayEntries.length === 0) result.push([plain(t('studio.noSavedCalls'), 'subtle')]);
  for (const call of snapshot.replayEntries) {
    const [mark, status, tone] = call.status === 'unfinished' ? ['·', t('status.noResult'), 'warning'] as const : agentState(call.status);
    result.push([plain(`${mark} ${oneLine(call.label)}`, tone), plain(`  ${status} · ${oneLine(call.executor)}`, 'subtle')]);
    if (call.error) result.push(...wrappedRows(displayMessage(call.error), width, 'error'));
    if (Object.hasOwn(call, 'value')) result.push(...wrappedRows(resultText(call.value), width));
  }
  return result;
}

function runPage(state: StudioState, width: number, height: number): Page {
  const run = state.run;
  if (!run) return { rows: [[plain(t('studio.noRunOpen'), 'heading')], [button(t('studio.tryDemo'), 'demo', false, true)]] };
  const [mark, status, tone] = runState(run.state);
  const engine = run.executor === 'fake'
    ? plain(run.demo ? t('studio.demoSimulation') : t('studio.localSimulation'), 'accent')
    : plain(t('studio.realHarness', { harness: executorName(run.executor) }), 'warning');
  const elapsed = duration(Math.max(0, run.durationMs ?? state.now - run.startedAt));
  const stateLabel = plain(`${mark} ${status}`, tone);
  const headerActions: Segment[] = [];
  if (run.id && !run.demo) headerActions.push(button(t('studio.journal'), 'inspect-run'));
  if (run.state === 'running') headerActions.push(button(t('studio.stop'), 'cancel'));
  else if (width >= 44 || headerActions.length === 0) headerActions.push(plain(elapsed, 'subtle'));
  const budget = run.budget === null
    ? [plain(t('studio.outputInput', { output: run.output, input: run.input }))]
    : [
      plain(`${t('studio.outputBudgetValue', { output: run.output, budget: run.budget })} `, run.output >= run.budget ? 'warning' : 'heading'),
      ...(width < 36 ? [] : [plain(progress(run.output, run.budget, Math.min(20, Math.max(8, Math.floor(width / 4)))), 'accent')]),
    ];
  if (run.budget !== null && width >= 62) budget.push(plain(`  ·  ${plural(run.input, 'studio.input')}`, 'subtle'));
  if (run.costUsd !== undefined) budget.push(plain(`  ·  ${cost(run.costUsd)}`, 'subtle'));
  const actions = controls(
    button(t('studio.agents'), 'pane:agents', state.runPane === 'agents'),
    button(t('studio.activity'), 'pane:activity', state.runPane === 'activity'),
    button(t('studio.result'), 'pane:result', state.runPane === 'result'),
  );
  const title = width >= 42 && run.phase ? `${oneLine(run.title)}  ·  ${oneLine(run.phase)}` : oneLine(run.title);
  const header = [
    apart([plain(title, 'heading')], controls(...headerActions), width),
    apart([engine], [stateLabel], width),
    budget,
    actions,
  ];
  const area = Math.max(0, height - header.length - 1);
  const layout = panels(width, area, state.runPane === 'agents');
  const running = run.agents.filter((agent) => agent.status === 'running').length;
  const selection = listRows(
    run.agents, 0, layout.leftHeight, plural(run.agents.length, 'studio.agentCount', { running }),
    t('studio.noAgentLaunched'), (agent, index) => button(
      `${agentState(agent.status)[0]} ${oneLine(agent.label)}`, `agent:${index}`,
      index === state.agentIndex && state.runPane === 'agents', false, agentState(agent.status)[2],
    ),
    layout.leftWidth, false, state.agentIndex,
  );
  const doc = runDocument(state, run, layout.rightWidth);
  const detail = scrollDocument(doc, layout.rightWidth, layout.rightHeight, state.detailOffset);
  return { rows: [...header, [], ...combine(layout, selection, detail.rows)], maxDetailOffset: detail.maxDetailOffset };
}

function runDocument(state: StudioState, run: StudioRun, width: number): Row[] {
  if (state.runPane === 'activity') return run.activity.length
    ? run.activity.toReversed().flatMap((message) => wrappedRows(message, width))
    : [[plain(t('studio.noActivity'), 'subtle')]];
  if (state.runPane === 'result') {
    if (run.error && run.result !== undefined) {
      return [...wrappedRows(run.error, width, 'error'), [], [plain(t('studio.partialResult'), 'heading')], ...wrappedRows(resultText(run.result), width)];
    }
    if (run.error) return wrappedRows(run.error, width, 'error');
    if (run.result !== undefined) return wrappedRows(resultText(run.result), width);
    return [[plain(run.state === 'running' || run.state === 'stopping' ? t('studio.waitingResult') : t('studio.noResult'), 'subtle')]];
  }
  const agent = run.agents[state.agentIndex];
  if (!agent) return [[plain(t('studio.selectAgent'), 'subtle')]];
  const [mark, status, tone] = agentState(agent.status);
  const result: Row[] = [
    [plain(oneLine(agent.label), 'heading')],
    [plain(`${mark} ${status}`, tone), plain(`  ·  ${oneLine(agent.executor)}`, 'subtle')],
    [plain(`${plural(agent.output, 'studio.outputTokens')}${agent.durationMs === undefined ? '' : `  ·  ${duration(agent.durationMs)}`}`)],
  ];
  if (agent.model) result.push(...wrappedRows(t('studio.modelValue', { model: agent.model }), width, 'subtle'));
  if (agent.tool) result.push(...wrappedRows(t('studio.toolValue', { tool: agent.tool }), width, 'accent'));
  if (agent.detail) result.push(...wrappedRows(agent.detail, width, agent.status === 'error' ? 'error' : undefined));
  return result;
}

function progress(value: number, total: number, width: number): string {
  const filled = Math.min(width, Math.max(0, Math.floor((value / Math.max(1, total)) * width)));
  return `${'━'.repeat(filled)}${'─'.repeat(width - filled)}`;
}

interface PanelLayout {
  leftWidth: number;
  rightWidth: number;
  leftHeight: number;
  rightHeight: number;
  wide: boolean;
}

function panels(width: number, height: number, compactList = true): PanelLayout {
  if (width >= 74) {
    const leftWidth = Math.min(46, Math.floor(width * 0.37));
    return { leftWidth, rightWidth: width - leftWidth - 3, leftHeight: height, rightHeight: height, wide: true };
  }
  const leftHeight = compactList ? Math.min(7, Math.max(0, Math.floor(height * 0.5))) : 0;
  return { leftWidth: width, rightWidth: width, leftHeight, rightHeight: height - leftHeight, wide: false };
}

function combine(layout: PanelLayout, left: Row[], right: Row[]): Row[] {
  if (!layout.wide) return [...fill(left, layout.leftHeight), ...fill(right, layout.rightHeight)];
  return Array.from({ length: layout.leftHeight }, (_, index) => [
    ...pad(left[index] ?? [], layout.leftWidth),
    plain(' │ ', 'line'),
    ...fit(right[index] ?? [], layout.rightWidth),
  ]);
}

function listRows<T>(
  items: T[], offset: number, height: number, title: string, empty: string,
  item: (value: T, index: number) => Segment,
  width: number, loading: boolean, followIndex?: number,
): Row[] {
  if (height <= 0) return [];
  if (items.length === 0) return [[plain(title, 'heading')], [plain(empty, 'subtle')]];
  const capacity = Math.max(0, height - 1);
  const tracked = followIndex === undefined ? offset : Math.max(offset, followIndex - capacity + 1);
  const start = Math.min(Math.max(0, items.length - capacity), Math.max(0, tracked));
  const selected = items.slice(start, start + capacity);
  const indicator = loading ? t('studio.loading') : items.length > selected.length
    ? `${count(start + 1)}–${count(start + selected.length)}/${count(items.length)}`
    : count(items.length);
  return [
    apart([plain(title, 'heading')], [plain(indicator, 'subtle')], width),
    ...selected.map((entry, index) => [item(entry, index + start)]),
  ];
}

function scrollDocument(rows: Row[], width: number, height: number, offset: number): { rows: Row[]; maxDetailOffset: number } {
  if (height <= 0) return { rows: [], maxDetailOffset: 0 };
  if (rows.length <= height) return { rows: fill(rows, height), maxDetailOffset: 0 };
  if (height === 1) return { rows: [rows[Math.min(Math.max(offset, 0), rows.length - 1)]!], maxDetailOffset: rows.length - 1 };
  const countVisible = height - 1;
  const maxDetailOffset = rows.length - countVisible;
  const start = Math.min(Math.max(offset, 0), maxDetailOffset);
  const controlsRow = controls(button('↑', 'scroll:up'), button('↓', 'scroll:down'));
  const range = plain(`${count(start + 1)}–${count(start + countVisible)}/${count(rows.length)}`, 'subtle');
  return { rows: [...rows.slice(start, start + countVisible), apart([range], controlsRow, width)], maxDetailOffset };
}

function resultText(value: unknown): string {
  try {
    return textBlock(value);
  } catch {
    return t('studio.resultUnavailable');
  }
}

function editableText(value: string): string {
  return terminalText(value).replaceAll('\n', '↵');
}

function wrappedRows(value: string, width: number, style?: Style): Row[] {
  if (width < 1) return [];
  const rows: Row[] = [];
  for (const line of terminalText(value).split('\n')) {
    let partial = '';
    let columns = 0;
    for (const { segment } of graphemes.segment(line)) {
      const size = glyphWidth(segment);
      if (columns + size > width && partial.length) {
        rows.push([plain(partial, style)]);
        partial = '';
        columns = 0;
      }
      if (size <= width) {
        partial += segment;
        columns += size;
      }
    }
    rows.push([plain(partial, style)]);
  }
  return rows;
}

function plain(text: string, style?: Style): Segment {
  return { text, ...(style === undefined ? {} : { style }) };
}

function button(text: string, action: string, selected = false, primary = false, tone?: Style): Segment {
  return { text, action, selected, style: selected ? 'selected' : primary ? 'primary' : tone ?? 'button' };
}

function controls(...buttons: Segment[]): Row {
  return buttons.flatMap((segment, index) => index === 0 ? [segment] : [gap, segment]);
}

function pack(segments: Segment[], width: number): Row[] {
  const rows: Row[] = [];
  let row: Row = [];
  for (const segment of segments) {
    if (row.length && rowWidth(row) + 1 + rowWidth([segment]) > width) {
      rows.push(row);
      row = [];
    }
    if (row.length) row.push(gap);
    row.push(segment);
  }
  if (row.length) rows.push(row);
  return rows;
}

function apart(left: Row, right: Row, width: number): Row {
  const suffix = fit(right, width);
  return [...pad(left, width - rowWidth(suffix)), ...suffix];
}

function fill(rows: Row[], height: number): Row[] {
  return Array.from({ length: Math.max(0, height) }, (_, index) => rows[index] ?? []);
}

function pad(row: Row, width: number): Row {
  const fitted = fit(row, width);
  return [...fitted, plain(' '.repeat(Math.max(0, width - rowWidth(fitted))))];
}

function fit(row: Row, width: number): Row {
  const result: Row = [];
  let left = width;
  for (const segment of row) {
    const edges = segment.action ? 2 : 0;
    if (left <= edges) break;
    const value = terminalText(segment.text).replaceAll('\n', ' ');
    const text = truncate(value, left - edges);
    result.push({ ...segment, text });
    left -= columnsOf(text) + edges;
  }
  return result;
}

function rowWidth(row: Row): number {
  return row.reduce((width, segment) => width + columnsOf(segment.text) + (segment.action ? 2 : 0), 0);
}

function draw(rows: Row[], width: number, height: number, margin: number, focus: string | undefined, color: boolean): StudioFrame {
  const hits: Hit[] = [];
  const actions = new Set<string>();
  const screen = fill(rows, height).map((row, index) => {
    let column = margin + 1;
    const leftEdge = ' '.repeat(margin);
    const line = pad(row, width).map((segment) => {
      let text = segment.text;
      const focused = segment.action !== undefined && segment.action === focus;
      if (segment.action) {
        text = `${focused ? '›' : segment.selected ? '▸' : ' '}${text} `;
        hits.push({ row: index + 1, start: column, end: column + columnsOf(text) - 1, action: segment.action });
        actions.add(segment.action);
      }
      column += columnsOf(text);
      const style = focused ? 'focus' : segment.style;
      return color && style ? `\u001b[${styles[style]}m${text}\u001b[0m` : text;
    }).join('');
    return leftEdge + line + leftEdge;
  });
  return { text: screen.join('\r\n'), hits, actions: [...actions] };
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function columnsOf(text: string): number {
  if (/^[ -~]*$/.test(text)) return text.length;
  let width = 0;
  for (const { segment } of graphemes.segment(text)) width += glyphWidth(segment);
  return width;
}

function glyphWidth(glyph: string): number {
  // Combining marks and formatting characters add no cells on their own.
  const visible = glyph.replace(/[\p{Mark}\p{Cf}]/gu, '');
  if (!visible) return 0;
  if (/\p{Emoji_Presentation}|\p{Emoji}\uFE0F|\u20e3/u.test(glyph)) return 2;
  const code = visible.codePointAt(0)!;
  return (code >= 0x1100 && code <= 0x115f)
    || code === 0x2329 || code === 0x232a
    || (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f)
    || (code >= 0xac00 && code <= 0xd7a3)
    || (code >= 0xf900 && code <= 0xfaff)
    || (code >= 0xfe10 && code <= 0xfe19)
    || (code >= 0xfe30 && code <= 0xfe6f)
    || (code >= 0xff01 && code <= 0xff60)
    || (code >= 0xffe0 && code <= 0xffe6)
    || (code >= 0x1b000 && code <= 0x1b2ff)
    || (code >= 0x1f200 && code <= 0x1f251)
    || (code >= 0x20000 && code <= 0x3fffd) ? 2 : 1;
}

function truncate(text: string, width: number): string {
  if (width <= 0) return '';
  const length = columnsOf(text);
  if (length <= width) return text;
  let out = '';
  let used = 0;
  for (const { segment } of graphemes.segment(text)) {
    const size = glyphWidth(segment);
    if (used + size >= width) break;
    out += segment;
    used += size;
  }
  return `${out}…`;
}

function tail(text: string, width: number): string {
  if (width <= 0) return '';
  if (columnsOf(text) <= width) return text;
  const glyphs = [...graphemes.segment(text)];
  let used = 1;
  let out = '';
  for (let index = glyphs.length - 1; index >= 0; index--) {
    const glyph = glyphs[index]!.segment;
    const size = glyphWidth(glyph);
    if (used + size > width) break;
    out = glyph + out;
    used += size;
  }
  return `…${out}`;
}

function finiteSize(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}
