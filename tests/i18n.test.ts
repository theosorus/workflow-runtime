import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';
import { buildWorkflowTurn, validateBuilderRequest } from '../src/cli/builder.js';
import type { StudioState } from '../src/cli/studio/types.js';
import { renderStudio } from '../src/cli/studio/view.js';
import { dateTime } from '../src/cli/terminal.js';
import { resolveLanguage } from '../src/errors.js';
import { mergeEnv } from '../src/executor/claude-code.js';
import { FakeExecutor } from '../src/executor/fake.js';
import { AGENT_ERROR_CODES } from '../src/executor/types.js';
import {
  PUBLIC_ERROR_CODES,
  catalogFor,
  displayMessage,
  localizeDescriptor,
  plural,
  translate,
  withLocale,
  type Language,
} from '../src/i18n.js';
import { readJournal } from '../src/journal/format.js';
import { inspectWorkflowRun } from '../src/journal/inspect.js';
import { runWorkflow } from '../src/run.js';
import { describeWorkflowGraph, type GraphNode } from '../src/script/graph.js';
import { script, withTempDir } from './helpers.js';

async function cli(args: string[], language?: string) {
  const previous = process.env.DW_LANG;
  if (language === undefined) delete process.env.DW_LANG;
  else process.env.DW_LANG = language;
  let stdout = '';
  let stderr = '';
  try {
    const code = await main(args, {
      stdout: (text) => { stdout += text; },
      stderr: (text) => { stderr += text; },
    });
    const preserved = process.env.DW_LANG;
    return { code, stdout, stderr, preserved };
  } finally {
    if (previous === undefined) delete process.env.DW_LANG;
    else process.env.DW_LANG = previous;
  }
}

function placeholders(template: string): string[] {
  return [...template.matchAll(/\{([A-Za-z0-9_.-]+)\}/g)].map((match) => match[1]!);
}

function findNode(nodes: GraphNode[], key: string): GraphNode | undefined {
  for (const node of nodes) {
    if (node.titleKey === key) return node;
    const found = findNode(node.children, key);
    if (found) return found;
  }
  return undefined;
}

describe('catalogues et repli de langue', () => {
  it('garantit la parité des clés et des placeholders et interpole chaque message', () => {
    const french = catalogFor('fr');
    const english = catalogFor('en');
    expect(Object.keys(english).sort()).toEqual(Object.keys(french).sort());
    for (const key of Object.keys(french)) {
      const fr = french[key]!;
      const en = english[key]!;
      expect(placeholders(en).sort(), key).toEqual(placeholders(fr).sort());
      const names = new Set([...placeholders(fr), ...placeholders(en)]);
      const params = Object.fromEntries([...names].map((name) => [name, name === 'count' ? 2 : 'x']));
      expect(translate('fr', key, params).length, key).toBeGreaterThan(0);
      expect(translate('en', key, params).length, key).toBeGreaterThan(0);
    }
    expect(() => translate('en', 'cli.line', {})).toThrow('Missing parameter line');
    expect(() => translate('en', 'cli.line', { line: Number.NaN })).toThrow('Invalid parameter line');
    expect(translate('en', 'missing.key')).toBe('missing.key');
  });

  it('formate les pluriels, nombres et dates dans chaque langue', () => {
    expect([0, 1, 2].map((count) => plural(count, 'run.success', {}, 'fr'))).toEqual([
      '0 réussite', '1 réussite', '2 réussites',
    ]);
    expect([0, 1, 2].map((count) => plural(count, 'run.success', {}, 'en'))).toEqual([
      '0 successes', '1 success', '2 successes',
    ]);
    expect(translate('fr', 'cli.line', { line: 12_000 })).toBe(`Ligne ${new Intl.NumberFormat('fr-FR').format(12_000)}`);
    expect(translate('en', 'cli.line', { line: 12_000 })).toBe(`Line ${new Intl.NumberFormat('en-US').format(12_000)}`);
    expect(dateTime(0, 'fr')).toBe(new Intl.DateTimeFormat('fr-FR', { dateStyle: 'short', timeStyle: 'short' }).format(0));
    expect(dateTime(0, 'en')).toBe(new Intl.DateTimeFormat('en-US', { dateStyle: 'short', timeStyle: 'short' }).format(0));
  });

  it('conserve le texte original et applique le repli par code, par français puis explicite', () => {
    const localized = localizeDescriptor({ code: 'AUTH', message: 'provider raw text' }, 'en', 'harness');
    expect(localized).toMatchObject({
      code: 'AUTH',
      message: 'provider raw text',
      localizedMessage: catalogFor('en')['error.AUTH'],
      origin: 'harness',
      locale: 'en',
    });
    expect(localized).not.toHaveProperty('messageKey');
    expect(displayMessage(localized, 'fr')).toBe(catalogFor('fr')['error.AUTH']);
    const stored = { message: 'original', localizedMessage: 'Message français', locale: 'fr' as const, origin: 'runtime' as const };
    expect(displayMessage(stored, 'en')).toBe('Message français');
    expect(displayMessage({ message: 'raw user text', origin: 'user' }, 'en')).toContain('Untranslated original text: raw user text');
    expect(displayMessage({ message: 'texte utilisateur', origin: 'user' }, 'fr')).toContain('Texte d’origine non traduit : texte utilisateur');
  });

  it('refuse une langue invalide avec le code stable et une localizedMessage', () => {
    expect(() => resolveLanguage('de')).toThrow(expect.objectContaining({ code: 'INVALID_LANGUAGE' }));
    withLocale('en', () => {
      try {
        resolveLanguage('de');
        throw new Error('expected INVALID_LANGUAGE');
      } catch (error) {
        expect(error).toMatchObject({
          code: 'INVALID_LANGUAGE',
          message: 'unsupported language: de',
          localizedMessage: 'Unsupported language "de". Use fr or en.',
          locale: 'en',
        });
      }
    });
  });

  it('garde le registre des codes existant et sans doublon', () => {
    expect(new Set(PUBLIC_ERROR_CODES).size).toBe(PUBLIC_ERROR_CODES.length);
    expect(PUBLIC_ERROR_CODES).toContain('AGENT_STALLED');
    expect(PUBLIC_ERROR_CODES).toContain('INVALID_LANGUAGE');
    for (const code of AGENT_ERROR_CODES) expect(PUBLIC_ERROR_CODES).toContain(code);
  });
});

describe('priorité et surfaces du CLI', () => {
  it('utilise flag > DW_LANG > fr sans consommer la variable du processus', async () => {
    const french = await cli(['--help']);
    expect(french.stdout).toContain('Commandes');
    expect(french.stdout).toContain('dw run <fichier>');
    const english = await cli(['--help'], 'en');
    expect(english.stdout).toContain('Commands');
    expect(english.stdout).toContain('dw run <file>');
    expect(english.preserved).toBe('en');
    const flag = await cli(['--help', '--lang', 'fr'], 'en');
    expect(flag.stdout).toContain('Commandes');
    expect(flag.stdout).toContain('dw run <fichier>');
  });

  it('retourne INVALID_LANGUAGE et le code de sortie 2 pour un flag ou une variable invalide', async () => {
    for (const result of [await cli(['--lang', 'de', '--help'], 'en'), await cli(['--help'], 'de')]) {
      expect(result.code).toBe(2);
      expect(JSON.parse(result.stdout).error).toMatchObject({
        code: 'INVALID_LANGUAGE',
        message: 'unsupported language: de',
        localizedMessage: expect.any(String),
      });
    }
  });

  const cases: Array<{ name: string; args: string[]; fr: string; en: string; json?: boolean }> = [
    { name: 'parse', args: ['run', 'x.js', '--nope'], fr: 'Arguments invalides', en: 'Invalid arguments' },
    { name: 'run', args: ['run', 'unused.js', '--concurrency', '0', '--format', 'json'], fr: '--concurrency doit être un entier positif.', en: '--concurrency must be a positive integer.', json: true },
    { name: 'resume', args: ['resume', 'wf_x', 'unused.js', '--concurrency', '0', '--format', 'json'], fr: '--concurrency doit être un entier positif.', en: '--concurrency must be a positive integer.', json: true },
    { name: 'demo', args: ['demo', '--events', '--json'], fr: 'Choisis un seul mode de sortie', en: 'Choose only one output mode' },
    { name: 'builder', args: ['builder', '--request', '{}', '--executor', 'fake', '--format', 'json'], fr: 'La conversation doit contenir une demande.', en: 'The conversation must contain a request.', json: true },
    { name: 'models', args: ['models', '--format', 'json'], fr: 'Choisis un seul harnais', en: 'Choose one harness', json: true },
    { name: 'graph', args: ['graph', '/definitely/missing/workflow.js', '--format', 'json'], fr: 'Le fichier du workflow est introuvable', en: 'Workflow script file not found', json: true },
    { name: 'check', args: ['check', '/definitely/missing/workflow.js', '--format', 'json'], fr: 'Le fichier du workflow est introuvable', en: 'Workflow script file not found', json: true },
    { name: 'runs', args: ['runs', '--journal-dir', '', '--format', 'json'], fr: '--journal-dir doit désigner un dossier.', en: '--journal-dir must name a directory.', json: true },
    { name: 'inspect', args: ['inspect', 'wf_x', '--journal-dir', '', '--format', 'json'], fr: '--journal-dir doit désigner un dossier.', en: '--journal-dir must name a directory.', json: true },
  ];

  it.each(cases)('applique le flag au-dessus de DW_LANG pour $name', async ({ args, fr, en, json }) => {
    for (const locale of ['fr', 'en'] as const) {
      const result = await cli([...args, '--lang', locale], locale === 'fr' ? 'en' : 'fr');
      expect(result.stdout + result.stderr).toContain(locale === 'fr' ? fr : en);
      if (json) expect(JSON.parse(result.stdout).error.locale).toBe(locale);
    }
  });

  it('transmet la langue résolue au Studio', async () => {
    const previous = process.env.DW_LANG;
    process.env.DW_LANG = 'fr';
    let captured: Language | undefined;
    try {
      const code = await main(['studio', '--lang', 'en'], {
        stdout: () => {}, stderr: () => {},
        terminal: { color: false, studio: async (options) => { captured = options.locale; return 0; } },
      });
      expect(code).toBe(0);
      expect(captured).toBe('en');
      expect(process.env.DW_LANG).toBe('fr');
    } finally {
      if (previous === undefined) delete process.env.DW_LANG;
      else process.env.DW_LANG = previous;
    }
  });
});

describe('API, VM et reprise inter-langues', () => {
  it('localise le diagnostic primaire sans classifier ni réécrire le texte du harnais', async () => {
    const executor = new FakeExecutor({ respond: () => ({ status: 'error', error: { code: 'AUTH', message: 'provider raw text' } }) });
    const result = await runWorkflow({ script: script("return await agent('x')"), executors: [executor], locale: 'en' });
    const error = result.agents[0]?.error;
    expect(error).toMatchObject({
      code: 'AUTH', message: 'provider raw text', localizedMessage: catalogFor('en')['error.AUTH'], origin: 'harness', locale: 'en',
    });
    expect(error).not.toHaveProperty('messageKey');
    const french = await runWorkflow({
      script: script("return await agent('x')"),
      executors: [new FakeExecutor({ respond: () => ({ status: 'error', error: { code: 'AUTH', message: 'provider raw text' } }) })],
    });
    expect(french.agents[0]?.error?.localizedMessage).toBe(catalogFor('fr')['error.AUTH']);
    await expect(runWorkflow({ script: script('return null'), locale: 'de' as Language })).rejects.toMatchObject({ code: 'INVALID_LANGUAGE' });
  });

  it('ne localise jamais la copie des erreurs visible dans la VM', async () => {
    const source = script(`const D = globalThis['Da' + 'te']
      let clock
      try { D.now() } catch (error) { clock = error.message }
      let agentError
      try { await agent('x', { dw: { executor: 'missing' } }) } catch (error) {
        agentError = { message: error.message, code: error.code, localized: error.localizedMessage ?? null, key: error.messageKey ?? null }
      }
      return { clock, agentError }`);
    const outcomes = [];
    for (const locale of ['fr', 'en'] as const) {
      const result = await runWorkflow({ script: source, executors: [new FakeExecutor()], defaultExecutor: 'fake', locale });
      outcomes.push(result.result);
    }
    expect(outcomes[0]).toEqual(outcomes[1]);
    expect(outcomes[0]).toMatchObject({
      clock: expect.stringContaining('not available in workflow scripts'),
      agentError: { message: expect.stringContaining('unknown executor'), code: 'UNKNOWN_EXECUTOR', localized: null, key: null },
    });
  });

  it('localise les issues de branches sans réécrire leur texte original ni les journaux historiques', async () => {
    for (const locale of ['fr', 'en'] as const) {
      const result = await runWorkflow({
        script: script("return parallel([() => { throw new Error('branch raw') }])"), locale,
      });
      expect(result.issues[0]?.error).toMatchObject({
        message: 'branch raw', origin: 'script', locale,
        localizedMessage: expect.stringContaining('branch raw'),
      });
      expect(result.issues[0]?.error.localizedMessage).toContain(locale === 'fr' ? 'Texte d’origine non traduit' : 'Untranslated original text');
      expect(result.logs[0]).toContain('failed');
    }
  });

  it('réutilise les mêmes appels et retranscrit les descripteurs lors des reprises fr/en/fr', async () => {
    await withTempDir(async (directory) => {
      const executor = new FakeExecutor({ capabilities: { enforceReadOnly: false } });
      const options = {
        script: script("return await agent('x', { dw: { permissions: { mode: 'read-only' } } })"),
        executors: [executor], journalDir: directory, runId: 'wf_i18n',
      };
      const first = await runWorkflow({ ...options, locale: 'fr' });
      expect(first.agents[0]?.status).toBe('ok');
      expect(executor.calls).toHaveLength(1);
      const second = await runWorkflow({ ...options, locale: 'en', resumeFrom: 'wf_i18n' });
      expect(second.agents[0]?.status).toBe('cached');
      expect(executor.calls).toHaveLength(1);
      const third = await runWorkflow({ ...options, locale: 'fr', resumeFrom: 'wf_i18n' });
      expect(third.agents[0]?.status).toBe('cached');
      expect(executor.calls).toHaveLength(1);
      const state = await readJournal(join(directory, 'wf_i18n', 'journal.jsonl'));
      expect(state.generations).toHaveLength(3);
      const planKeys = state.generations.map((generation) => generation.planKey);
      expect(planKeys.every((key) => typeof key === 'string' && key.length > 0)).toBe(true);
      expect(new Set(planKeys).size).toBe(1);
      const inspection = await inspectWorkflowRun({ journalDir: directory, runId: 'wf_i18n', locale: 'en' });
      expect(inspection.replayEntries[0]?.permissionGaps?.[0]).toMatchObject({
        message: catalogFor('fr')['permission.readOnly'],
        localizedMessage: catalogFor('en')['permission.readOnly'],
        messageKey: 'permission.readOnly', origin: 'runtime', locale: 'en',
      });
    });
  });

  it('retranscrit les échecs dans dw runs sans modifier leur texte original', async () => {
    await withTempDir(async (directory) => {
      await expect(runWorkflow({
        script: script("throw new Error('échec brut')"), journalDir: directory, runId: 'wf_failed', locale: 'fr',
      })).rejects.toMatchObject({ code: 'SCRIPT_ERROR' });
      const result = await cli(['runs', '--journal-dir', directory, '--format', 'json', '--lang', 'en'], 'fr');
      expect(result.code).toBe(0);
      const entry = JSON.parse(result.stdout).runs.find((run: { runId: string }) => run.runId === 'wf_failed');
      expect(entry.failure).toMatchObject({
        code: 'SCRIPT_ERROR', message: 'échec brut', localizedMessage: catalogFor('en')['error.SCRIPT_ERROR'],
        origin: 'script', locale: 'en',
      });
    });
  });

  it('retire DW_LANG seulement de la copie destinée aux harnais', () => {
    const previous = process.env.DW_LANG;
    process.env.DW_LANG = 'en';
    try {
      const env = mergeEnv({ DW_LANG: 'fr', KEEP: 'yes' });
      expect(env.DW_LANG).toBeUndefined();
      expect(env.KEEP).toBe('yes');
      expect(process.env.DW_LANG).toBe('en');
    } finally {
      if (previous === undefined) delete process.env.DW_LANG;
      else process.env.DW_LANG = previous;
    }
  });
});

describe('graphe, création, Builder et Studio', () => {
  it('localise les libellés générés du graphe sans traduire les données du script', async () => {
    await withTempDir(async (directory) => {
      const path = join(directory, 'workflow.js');
      await writeFile(path, `export const meta = { name: 'demo', description: 'User description' }
        const phaseName = 'Review'
        phase(phaseName)
        await parallel([() => agent('one', { label: 'One' }), () => agent('two', { label: 'Two' })])
      `);
      const english = await describeWorkflowGraph(path, { locale: 'en' });
      const french = await describeWorkflowGraph(path, { locale: 'fr' });
      expect(findNode(english.nodes, 'graph.parallel')).toMatchObject({
        title: 'Parallel', originalTitle: 'Parallèle', titleKey: 'graph.parallel', locale: 'en',
      });
      expect(findNode(french.nodes, 'graph.parallel')?.title).toBe('Parallèle');
      expect(findNode(english.nodes, 'graph.phase.dynamic')?.title).toBe('Dynamic phase');
      expect(english.meta.description).toBe('User description');
      expect(english.nodes.flatMap(function labels(node): string[] {
        return [node.title, ...node.children.flatMap(labels)];
      })).toContain('One');
    });
  });

  it('crée les nouveaux scripts dans la langue courante sans réécrire les fichiers existants', async () => {
    await withTempDir(async (directory) => {
      const englishPath = join(directory, 'english.js');
      const frenchPath = join(directory, 'french.js');
      expect((await cli(['init', englishPath, '--lang', 'en', '--format', 'human'], 'fr')).code).toBe(0);
      const english = await readFile(englishPath, 'utf8');
      expect(english).toContain("name: 'project-checklist'");
      expect(english).toContain("phase('Review')");
      expect((await cli(['init', frenchPath, '--format', 'human'])).code).toBe(0);
      expect(await readFile(frenchPath, 'utf8')).toContain("name: 'checklist-projet'");
      expect((await cli(['init', englishPath, '--lang', 'fr', '--format', 'json'])).code).toBe(1);
      expect(await readFile(englishPath, 'utf8')).toBe(english);
    });
  });

  it('suite le Builder simulé en anglais et transmet une consigne explicite sans post-traduire le modèle', async () => {
    const request = { messages: [{ role: 'user', content: 'Prepare a checklist' }], size: 'small' as const, clarify: true };
    const clarified = await cli(['builder', '--request', JSON.stringify(request), '--executor', 'fake', '--format', 'json', '--lang', 'en'], 'fr');
    expect(clarified.code).toBe(0);
    expect(JSON.parse(clarified.stdout).questions[0]).toMatchObject({
      prompt: 'What result do you want at the end of the workflow?',
      choices: expect.arrayContaining(['A checklist to follow']),
    });
    const routed = await cli(['builder', '--request', JSON.stringify({ ...request, clarify: false, allowedHarnesses: ['codex', 'opencode'] }),
      '--executor', 'fake', '--format', 'json', '--lang', 'en'], 'fr');
    expect(routed.code).toBe(0);
    const generated = JSON.parse(routed.stdout).script as string;
    expect(generated).toContain('const request =');
    expect(generated).toContain('let result =');
    expect(generated).toContain('Request: ');
    expect(generated).toContain('return result;');
    expect(generated).not.toContain('const demande =');
    const executor = new FakeExecutor({ respond: () => ({ structured: { message: 'Model answer', script: '', questions: [] } }) });
    const reply = await buildWorkflowTurn(validateBuilderRequest({ ...request, clarify: false }, 'en'), executor, { locale: 'en' });
    expect(reply.message).toBe('Model answer');
    expect(executor.prompts[0]).toContain('Explicit interface language: en');
  });

  it('conserve la géométrie du Studio dans les deux langues', () => {
    const state: StudioState = {
      tab: 'workflows', locale: 'en', cwd: '/project',
      workflows: [{ path: '/project/guide.js', label: 'Guide' }, { path: '/project/tests.js', label: 'Tests' }],
      workflowIndex: 0, workflowOffset: 0, workflowsLoading: false,
      runPane: 'agents', agentIndex: 0, history: [], historyIndex: 0, historyOffset: 0,
      historyLoading: false, inspecting: false, detailOffset: 0, now: 10_000,
    };
    for (const size of [{ columns: 40, rows: 16 }, { columns: 100, rows: 24 }]) {
      for (const locale of ['fr', 'en'] as const) {
        const frame = renderStudio({ ...state, locale }, size, false);
        const lines = frame.text.split('\r\n');
        expect(lines).toHaveLength(size.rows);
        for (const line of lines) expect(Array.from(line).length).toBeLessThanOrEqual(size.columns);
        for (const hit of frame.hits) {
          expect(hit.start).toBeGreaterThanOrEqual(1);
          expect(hit.end).toBeLessThanOrEqual(size.columns);
          expect(hit.row).toBeLessThanOrEqual(size.rows);
        }
      }
    }
    expect(renderStudio(state, { columns: 100, rows: 24 }, false).text).toContain('JavaScript scripts');
    expect(renderStudio(state, { columns: 100, rows: 24 }, false).text).toContain('Selected script');
    expect(renderStudio({ ...state, locale: 'fr' }, { columns: 100, rows: 24 }, false).text).toContain('Scripts JavaScript');
    expect(renderStudio({ ...state, locale: 'fr' }, { columns: 100, rows: 24 }, false).text).toContain('Script sélectionné');
  });
});
