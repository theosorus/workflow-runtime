import { stripVTControlCharacters } from 'node:util';
import { describe, expect, it } from 'vitest';
import type { StudioRun, StudioState } from '../src/cli/studio/types.js';
import { renderStudio } from '../src/cli/studio/view.js';

function studio(overrides: Partial<StudioState> = {}): StudioState {
  return {
    tab: 'workflows',
    cwd: '/projet',
    workflows: [{ path: '/projet/guide.js', label: 'Guide de prise en main' }, { path: '/projet/tests.js', label: 'Tests' }],
    workflowIndex: 0,
    workflowOffset: 0,
    workflowsLoading: false,
    runPane: 'agents',
    agentIndex: 0,
    history: [],
    historyIndex: 0,
    historyOffset: 0,
    historyLoading: false,
    inspecting: false,
    detailOffset: 0,
    now: 10_000,
    ...overrides,
  };
}

function currentRun(overrides: Partial<StudioRun> = {}): StudioRun {
  return {
    title: 'Relecture de la documentation',
    phase: 'Synthèse',
    state: 'running',
    executor: 'opencode',
    startedAt: 8500,
    budget: 100,
    input: 250,
    output: 12,
    costUsd: 0.01,
    agents: [{ label: 'Documentation', status: 'cached', executor: 'opencode', output: 8 }],
    activity: ['Lecture du README'],
    demo: false,
    ...overrides,
  };
}

describe('Studio terminal rendering', () => {
  it('shows side-by-side workflow panes in a wide terminal and stacks them in a narrow terminal', () => {
    const wide = renderStudio(studio(), { columns: 100, rows: 20 }, false);
    const compact = renderStudio(studio(), { columns: 35, rows: 16 }, false);
    expect(wide.text).toMatch(/Scripts JavaScript[^\r\n]*│[^\r\n]*Script sélectionné/);
    expect(compact.text).not.toContain('│');
    expect(compact.text).toContain('Script sélectionné');
    for (const frame of [wide, compact]) {
      expect(frame.actions.slice(0, 3)).toEqual(['tab:workflows', 'tab:run', 'tab:history']);
      expect(frame.actions).toEqual(expect.arrayContaining(['workflow:0', 'workflow:1', 'configure', 'demo', 'quit']));
      expect(frame.text.endsWith('\n')).toBe(false);
    }
  });

  it('positions mouse hits using terminal cells and maintains the same geometry with color disabled', () => {
    const state = studio({
      workflows: [{ label: 'Café', path: 'cafe.js' }, { label: '漢字 👩‍💻 e\u0301', path: 'wide.js' }],
      workflowIndex: 1,
      focus: 'workflow:1',
    });
    const plain = renderStudio(state, { columns: 90, rows: 15 }, false);
    const color = renderStudio(state, { columns: 90, rows: 15 }, true);
    const click = plain.hits.find((hit) => hit.action === 'workflow:1')!;
    expect(plain.text).toContain('›漢字 👩‍💻 e\u0301 ');
    expect(click.end - click.start + 1).toBe(11);
    expect(color.hits).toEqual(plain.hits);
    expect(color.text).toContain('\u001b[1;7;38;5;117m');
    expect(stripVTControlCharacters(color.text)).toBe(plain.text);
  });

  it('renders useful controls with group offsets and no hits beyond the visible screen', () => {
    const state = studio({
      workflows: Array.from({ length: 20 }, (_, index) => ({ label: `Script ${index}`, path: `/projet/${index}.js` })),
      workflowIndex: 8,
      workflowOffset: 7,
    });
    for (const size of [{ columns: 10, rows: 2 }, { columns: 23, rows: 8 }, { columns: 38, rows: 14 }, { columns: 97, rows: 25 }]) {
      const frame = renderStudio(state, size, false);
      const lines = frame.text.split('\r\n');
      expect(lines).toHaveLength(size.rows);
      for (const line of lines) expect(Array.from(line).length).toBeLessThanOrEqual(size.columns);
      for (const hit of frame.hits) {
        expect(hit.row).toBeGreaterThanOrEqual(1);
        expect(hit.row).toBeLessThanOrEqual(size.rows);
        expect(hit.start).toBeGreaterThanOrEqual(1);
        expect(hit.start).toBeLessThanOrEqual(hit.end);
        expect(hit.end).toBeLessThanOrEqual(size.columns);
        expect(frame.hits.filter((other) => other.row === hit.row && other.start <= hit.end && other.end >= hit.start)).toEqual([hit]);
      }
    }
    const view = renderStudio(state, { columns: 97, rows: 18 }, false);
    expect(view.actions).toContain('workflow:8');
    expect(view.actions).not.toContain('workflow:0');
  });

  it('renders the real engine, budget and current agents, and preserves a clickable stop control', () => {
    const frame = renderStudio(studio({ tab: 'run', run: currentRun(), focus: 'cancel' }), { columns: 100, rows: 20 }, false);
    expect(frame.text).toContain('Harnais réel · OpenCode');
    expect(frame.text).toContain('Sortie 12 / 100');
    expect(frame.text).toContain('En cache');
    expect(frame.text).toContain('›Arrêter ');
    expect(frame.actions).toEqual(expect.arrayContaining(['cancel', 'agent:0', 'pane:agents', 'pane:activity', 'pane:result']));

    const demo = renderStudio(studio({ tab: 'run', run: currentRun({ executor: 'fake', demo: true }) }), { columns: 38, rows: 16 }, false);
    expect(demo.text).toContain('Démo · Simulation');
    expect(demo.text).not.toContain('Harnais réel');
  });

  it('keeps Journal, stop and Result all clickable in a narrow run viewport', () => {
    const size = { columns: 24, rows: 16 };
    const frame = renderStudio(studio({ tab: 'run', run: currentRun({ id: 'wf_test' }) }), size, false);
    expect(frame.actions).toEqual(expect.arrayContaining(['inspect-run', 'cancel', 'pane:result']));
    const demo = renderStudio(studio({ tab: 'run', run: currentRun({ id: 'wf_demo', demo: true, executor: 'fake' }) }), size, false);
    expect(demo.actions).not.toContain('inspect-run');
  });

  it('shows partial results together with errors and surfaces the latest activity first', () => {
    const run = currentRun({
      state: 'partial', error: 'Le dernier agent a échoué.', result: 'Synthèse conservée.',
      activity: ['Premier événement', 'Dernier événement'],
    });
    const result = renderStudio(studio({ tab: 'run', runPane: 'result', run }), { columns: 80, rows: 20 }, false);
    expect(result.text).toContain('Le dernier agent a échoué.');
    expect(result.text).toContain('Synthèse conservée.');
    const activity = renderStudio(studio({ tab: 'run', runPane: 'activity', run }), { columns: 80, rows: 20 }, false);
    expect(activity.text.indexOf('Dernier événement')).toBeLessThan(activity.text.indexOf('Premier événement'));
  });

  it('scrolls the result document and never treats result text as terminal actions', () => {
    const result = Array.from({ length: 30 }, (_, index) => `ligne ${index}\u001b[2J`).join('\n');
    const state = studio({ tab: 'run', runPane: 'result', run: currentRun({ state: 'completed', result }), detailOffset: 999 });
    const frame = renderStudio(state, { columns: 70, rows: 17 }, false);
    expect(frame.text).toContain('ligne 29');
    expect(frame.text).not.toContain('ligne 0');
    expect(frame.text).not.toContain('\u001b');
    expect(frame.maxDetailOffset).toBeGreaterThan(0);
    expect(frame.actions).toEqual(expect.arrayContaining(['scroll:up', 'scroll:down']));
    expect(frame.actions.some((action) => action.startsWith('ligne'))).toBe(false);
  });

  it('shows durable history details without offering to resume an unconfirmed run', () => {
    const current = {
      runId: 'wf_fixture',
      path: '/projet/.dw/runs/wf_fixture/journal.jsonl',
      updatedAt: 1000,
      workflow: 'Guide',
      status: 'unconfirmed',
      started: 3,
      reused: 1,
      incompleteTail: true,
      unfinishedWriters: 1, executors: ['fake'], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    } as const;
    const state = studio({
      tab: 'history',
      history: [current],
      inspection: {
        version: 1,
        runId: current.runId,
        incompleteTail: true,
        generations: [{ generation: 0, workflow: 'Guide', started: 3, reused: 1, unconfirmed: true }],
        replayEntries: [{ generation: 0, callId: 'a0', slot: '0', label: 'Résumé', executor: 'fake', canWrite: false, status: 'ok', value: 'Contenu durable' }],
      },
    });
    const frame = renderStudio(state, { columns: 90, rows: 22 }, false);
    expect(frame.text).toContain('Arrêt incertain');
    expect(frame.text).toContain('Contenu durable');
    expect(frame.actions).toContain('history:0');
    expect(frame.actions).not.toContain('resume');
  });

  it('reports the actual history list bounds for mouse-wheel routing in both layouts', () => {
    const state = studio({
      tab: 'history',
      history: [{
        runId: 'wf_list', path: 'journal.jsonl', workflow: 'Wheel', status: 'completed', updatedAt: 1000,
        started: 1, reused: 0, incompleteTail: false, unfinishedWriters: 0, executors: ['fake'], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      }],
    });
    const wide = renderStudio(state, { columns: 100, rows: 24 }, false);
    const narrow = renderStudio(state, { columns: 54, rows: 24 }, false);
    for (const frame of [wide, narrow]) {
      const list = frame.historyList!;
      const selected = frame.hits.find(({ action }) => action === 'history:0')!;
      expect(selected.row).toBeGreaterThanOrEqual(list.top);
      expect(selected.row).toBeLessThanOrEqual(list.bottom);
      expect(selected.start).toBeGreaterThanOrEqual(list.left);
      expect(selected.end).toBeLessThanOrEqual(list.right);
    }
    const resume = narrow.hits.find(({ action }) => action === 'resume')!;
    expect(resume.start).toBeLessThan(narrow.historyList!.right);
    expect(resume.row).toBeGreaterThan(narrow.historyList!.bottom);
  });

  it('labels an actual launch and keeps raw arguments inside the editor only', () => {
    const form = { script: 'workflow.js', cwd: '/projet', executor: 'codex', args: '{"cle":"valeur"}', model: '', budget: '100', concurrency: '4' } as const;
    const page = renderStudio(studio({ form }), { columns: 92, rows: 22 }, false);
    expect(page.text).toContain('Lancer le run réel');
    expect(page.text).toContain('Fournis');
    expect(page.text).not.toContain(form.args);
    expect(page.actions).toEqual(expect.arrayContaining(['edit:args', 'edit:model', 'executor:codex', 'launch']));

    const dialog = renderStudio(studio({
      form,
      editor: { field: 'args', title: 'Arguments', value: form.args, cursor: 7, error: 'Valeur trop longue. '.repeat(30) },
    }), { columns: 24, rows: 8 }, true);
    expect(dialog.text).toContain('▏');
    expect(dialog.actions).toEqual(['edit:apply', 'edit:cancel']);
  });
});
