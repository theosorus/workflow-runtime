import { stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';
import { buildWorkflowTurn, validateBuilderRequest, type BuilderProgress } from '../src/cli/builder.js';
import { FakeExecutor } from '../src/executor/fake.js';
import { META, withTempDir } from './helpers.js';

const request = {
  messages: [{ role: 'user', content: 'Préparer une checklist.' }],
  size: 'small',
  clarify: true,
  constraints: ['lecture seule'],
};

async function callBuilder(value: typeof request & { readOnly?: boolean }, flags = ['--executor', 'fake']) {
  let stdout = '';
  const code = await main(['builder', '--request', JSON.stringify(value), '--format', 'json', ...flags], {
    stdout: (text) => { stdout += text; }, stderr: () => {},
  });
  return { code, reply: JSON.parse(stdout) };
}

describe('dw builder', () => {
  it('travaille dans le dossier --cwd sans le supprimer, et refuse un dossier absent', async () => {
    await withTempDir(async (directory) => {
      const direct = { ...request, clarify: false };
      const inFolder = await callBuilder(direct, ['--executor', 'fake', '--cwd', directory]);
      expect(inFolder.code).toBe(0);
      expect((await stat(directory)).isDirectory()).toBe(true);
      let stdout = '';
      const code = await main(['builder', '--request', JSON.stringify(direct), '--executor', 'fake', '--json',
        '--cwd', join(directory, 'absent')], { stdout: (text) => { stdout += text; }, stderr: () => {} });
      expect(code).not.toBe(0);
      expect(stdout).toContain('--cwd');
    });
  });

  it('respecte la lecture seule en simulation sans déduire des permissions du texte libre', async () => {
    const direct = { ...request, clarify: false };
    const example = await callBuilder({ ...direct, readOnly: true });
    expect(example.code).toBe(0);
    expect(example.reply.script).toContain('dw: { permissions: { mode: "read-only" } }');
    expect((await callBuilder(direct)).reply.script).not.toContain('permissions:');
    expect(() => validateBuilderRequest({ ...direct, readOnly: 'false' })).toThrow('booléen');
  });

  it('lit la requête depuis un fichier, clarifie puis propose et révise un script en simulation', async () => {
    await withTempDir(async (directory) => {
      const path = join(directory, 'conversation.json');
      await writeFile(path, JSON.stringify(request));
      let stdout = '';
      expect(await main(['builder', '--request', `@${path}`, '--executor', 'fake', '--json'], {
        stdout: (text) => { stdout += text; }, stderr: () => {},
      })).toBe(0);
      const clarification = JSON.parse(stdout);
      expect(clarification).toMatchObject({
        version: 1,
        questions: [{ prompt: expect.stringContaining('?'), choices: expect.arrayContaining(['Une checklist à suivre']) }],
      });
      expect(clarification).not.toHaveProperty('script');

      const messages = [...request.messages, { role: 'assistant', content: clarification.message },
        { role: 'user', content: 'Pour les nouveaux contributeurs.' }];
      const proposal = await callBuilder({ ...request, messages });
      expect(proposal).toMatchObject({ code: 0, reply: { script: expect.stringContaining('nouveaux contributeurs') } });
      expect(proposal.reply.script).toContain('Préparer une checklist.');
      expect(proposal.reply.script).not.toContain(clarification.message);

      const revision = { ...request, script: proposal.reply.script, messages: [...messages,
        { role: 'assistant', content: proposal.reply.message }, { role: 'user', content: 'Ajoute un rappel sur les tests.' }] };
      const revised = await callBuilder(revision);
      expect(revised).toMatchObject({ code: 0, reply: { script: expect.stringContaining('rappel sur les tests') } });
      expect(revised.reply.script.match(/Préparer une checklist/g)).toHaveLength(1);
    });
  });

  it('associe la demande de modification et le choix cliqué dans une simulation sur un script existant', async () => {
    const { reply } = await callBuilder(request);
    const messages = [...request.messages, { role: 'assistant', content: reply.message + '\n\n' + reply.questions[0].prompt },
      { role: 'user', content: reply.questions[0].prompt + '\n' + reply.questions[0].choices[0] }];
    const revision = { ...request, messages, script: META };
    const result = await callBuilder(revision);
    expect(result.reply.script).toContain('Préparer une checklist.');
    expect(result.reply.script).toContain(reply.questions[0].choices[0]);
    expect(result.reply.script).not.toContain(reply.message);
  });

  it('refuse une sélection incompatible avec les modèles autorisés avant de lancer le harnais', async () => {
    const policy = { executors: { codex: { enabled: true, models: ['modele-autorise'] } } };
    const flags = ['--executor', 'codex', '--model', 'autre-modele', '--permissions', JSON.stringify(policy)];
    expect(await callBuilder(request, flags)).toMatchObject({ code: 1, reply: { error: { code: 'NOT_AUTHORIZED' } } });
    expect(await callBuilder(request, ['--executor', 'codex', '--model', ' '])).toMatchObject({ code: 1, reply: { error: { code: 'INVALID_ARGUMENT' } } });
    // Without a default, a list of models still needs an explicit choice.
    expect(await callBuilder(request, ['--executor', 'codex', '--permissions', JSON.stringify(policy)]))
      .toMatchObject({ code: 1, reply: { error: { code: 'NOT_AUTHORIZED' } } });
  });

  it('transmet le contexte et le modèle choisi, collecte l’usage sans exécuter la proposition', async () => {
    const proposed = `${META}\nthrow new Error('ce workflow ne doit pas démarrer');`;
    const executor = new FakeExecutor({ id: 'codex', respond: () => ({
      structured: { message: 'Voici la proposition.', script: proposed, questions: [] }, usage: { input: 19, output: 31 },
    }) });
    const turn = validateBuilderRequest({ ...request, script: META });
    expect(await buildWorkflowTurn(turn, executor, { model: 'modele-auteur' })).toEqual({
      version: 1, message: 'Voici la proposition.', script: proposed, usage: { input: 19, output: 31 },
    });
    expect(executor.calls).toHaveLength(1);
    expect(executor.calls[0]?.request).toMatchObject({
      model: 'modele-auteur', allowedModels: ['modele-auteur'], permissions: { mode: 'read-only', tools: { allow: [] } },
    });
    expect(executor.prompts[0]).toContain(JSON.stringify(turn));
    expect(executor.prompts[0]).toContain('dw.executor: "codex"');
  });

  it('garde trois questions de quatre choix au plus au lieu de refuser la réponse', async () => {
    const executor = new FakeExecutor({ respond: () => ({
      structured: {
        message: 'Quelques précisions.', script: '',
        questions: Array.from({ length: 5 }, (_, index) => ({ prompt: `Question ${index + 1}`, choices: ['a', 'b', 'c', 'd', 'e', 'f'] })),
      },
    }) });
    const reply = await buildWorkflowTurn(validateBuilderRequest(request), executor);
    expect(reply.questions).toHaveLength(3);
    expect(reply.questions?.every(({ choices }) => choices.length === 4)).toBe(true);
    expect(reply).not.toHaveProperty('error');
  });

  it('redemande une fois une réponse au mauvais format, en disant pourquoi', async () => {
    let turn = 0;
    const executor = new FakeExecutor({ respond: () => (++turn === 1
      ? { structured: { message: 'Sans script.' } }
      : { structured: { message: 'Voici.', script: '', questions: [] } }) });
    const progress: BuilderProgress[] = [];
    const reply = await buildWorkflowTurn(validateBuilderRequest(request), executor, { onProgress: (event) => progress.push(event) });
    expect(reply.message).toBe('Voici.');
    expect(progress.filter(({ type }) => type === 'repair')).toMatchObject([{ attempt: 2, issues: [{ code: 'STRUCTURED_OUTPUT' }] }]);
    expect(executor.prompts.at(-1)).toContain('ne respectait pas le format attendu');
  });

  it('signale une proposition invalide et conserve la réponse de discussion', async () => {
    const executor = new FakeExecutor({ respond: () => ({
      structured: { message: 'Voilà.', script: 'export const meta =', questions: [] },
    }) });
    const reply = await buildWorkflowTurn(validateBuilderRequest(request), executor);
    expect(reply.message).toContain('Voilà.');
    expect(reply).not.toHaveProperty('script');
    expect(reply.issues).toMatchObject([{ code: 'SCRIPT_SYNTAX', line: 1 }]);
  });

  it('conserve les choix structurés sans publier un brouillon tant que le besoin se précise', async () => {
    const executor = new FakeExecutor({ respond: () => ({
      structured: { message: 'Précisons la portée.', script: META, questions: [{
        prompt: 'Quelles pages ?', choices: [' Toutes ', 'Pages principales', 'Toutes'],
      }] },
    }) });
    const reply = await buildWorkflowTurn(validateBuilderRequest(request), executor);
    expect(reply.questions).toEqual([{ prompt: 'Quelles pages ?', choices: ['Toutes', 'Pages principales'] }]);
    expect(reply).not.toHaveProperty('script');
  });

  it('propage l’annulation jusqu’au harnais', async () => {
    const controller = new AbortController();
    const executor = new FakeExecutor({ respond: () => {
      controller.abort(143);
      return { latencyMs: 5000 };
    } });
    await expect(buildWorkflowTurn(validateBuilderRequest(request), executor, { signal: controller.signal }))
      .rejects.toMatchObject({ code: 'ABORTED' });
    expect(executor.calls).toHaveLength(1);
    expect(executor.inFlight).toBe(0);
  });

  it('laisse le harnais choisir son modèle et rapporte celui qui a répondu', async () => {
    const executor = new FakeExecutor({ id: 'codex', respond: () => ({
      structured: { message: 'Bonjour.', script: '', questions: [] }, model: 'modele-du-harnais',
    }) });
    const reply = await buildWorkflowTurn(validateBuilderRequest({ ...request, clarify: false }), executor);
    expect(executor.calls[0]?.request).not.toHaveProperty('model');
    expect(executor.calls[0]?.request).not.toHaveProperty('allowedModels');
    expect(reply).toMatchObject({ message: 'Bonjour.', model: 'modele-du-harnais' });
  });
});

describe('harnais et corrections du builder', () => {
  const direct = { ...request, clarify: false, constraints: [] };
  const answer = (script: string, message = 'Voilà.') => ({
    structured: { message, script, questions: [] }, usage: { input: 10, output: 5 },
  });
  /** Answers one proposal per call, and the last one again. */
  const scripted = (...scripts: string[]) => {
    let index = 0;
    return new FakeExecutor({ id: 'codex', respond: () => answer(scripts[Math.min(index++, scripts.length - 1)]!) });
  };

  it('présente les harnais disponibles et leurs modèles sans les répéter dans le contexte', async () => {
    const executor = scripted(`${META}\nreturn agent('x', { dw: { executor: 'opencode' } })`);
    const catalog = Array.from({ length: 80 }, (_, index) => `fournisseur/modele-${index}`);
    await buildWorkflowTurn(validateBuilderRequest({
      ...direct, messages: [{ role: 'user', content: 'Utilise sonnet sur Claude.' }],
      harnesses: [{ id: 'claude', models: ['claude-sonnet-5-5'], defaultModel: 'claude-sonnet-5-5' },
        { id: 'opencode', models: [...catalog, 'anthropic/sonnet'] }, { id: 'codex' }],
    }), executor);
    const prompt = executor.prompts[0]!;
    expect(prompt).toContain('- claude-code · modèle par défaut claude-sonnet-5-5 · modèles claude-sonnet-5-5\n');
    expect(prompt).toContain('- opencode · modèles anthropic/sonnet, fournisseur/modele-0');
    expect(prompt).toContain('et 21 autres');
    expect(prompt).toContain('- codex\n');
    expect(prompt).not.toContain('"harnesses"');
  });

  it.each([
    [[{ id: 'codex' }, { id: 'codex' }]], [[{ id: 'claude' }, { id: 'claude-code' }]], [[{ models: [] }]],
    [[{ id: 'codex', models: 'gpt' }]], [[{ id: 'codex', defaultModel: '' }]], [{ codex: {} }],
  ])('refuse une liste de harnais invalide %#', (harnesses) => {
    expect(() => validateBuilderRequest({ ...direct, harnesses })).toThrow('harnais disponibles');
  });

  it('écrit dw.executor sous son nom canonique dans la proposition', async () => {
    const executor = scripted(`${META}
const a = await agent('a', { label: 'A', dw: { harness: "codex", permissions: { mode: 'read-only' } } })
const b = await agent('b' + a, { dw: { 'harness': 'claude' } })
const c = await agent('c' + await agent('d', { dw: { harness: 'opencode' } }), { dw: { harness: 'codex', executor: 'opencode' } })
return agent('e' + b + c, { dw: { executor: 'claude', /* gardé */ skills: [], harness: 'codex' } })`);
    const reply = await buildWorkflowTurn(validateBuilderRequest(direct), executor);
    expect(reply.issues).toBeUndefined();
    expect(reply.script).toBe(`${META}
const a = await agent('a', { label: 'A', dw: { executor: "codex", permissions: { mode: 'read-only' } } })
const b = await agent('b' + a, { dw: { executor: "claude-code" } })
const c = await agent('c' + await agent('d', { dw: { executor: 'opencode' } }), { dw: { executor: 'opencode' } })
return agent('e' + b + c, { dw: { executor: "claude-code", /* gardé */ skills: [] } })`);
    expect(executor.calls).toHaveLength(1);
  });

  it('fait corriger un script refusé et cumule l’usage', async () => {
    const fixed = `${META}\nreturn agent('x', { model: 'gpt-a', dw: { executor: 'codex' } })`;
    const executor = scripted(`${META}\nreturn agent('x', { dw: { harnais: 'codex' } })`,
      `${META}\nreturn agent('x', { model: 'gpt-inconnu', dw: { executor: 'codex' } })`, fixed);
    const progress: BuilderProgress[] = [];
    const reply = await buildWorkflowTurn(validateBuilderRequest({ ...direct, harnesses: [{ id: 'codex', models: ['gpt-a'] }] }), executor, {
      onProgress: (event) => progress.push(event),
    });
    expect(reply).toEqual({ version: 1, message: 'Voilà.', script: fixed, usage: { input: 30, output: 15 } });
    expect(executor.prompts[1]).toContain('Ligne 2 · option dw.harnais inconnue');
    expect(executor.prompts[2]).toContain('gpt-inconnu');
    expect(progress.filter(({ type }) => type === 'repair')).toMatchObject([
      { attempt: 2, issues: [{ code: 'INVALID_OPTION', line: 2 }] }, { attempt: 3, issues: [{ line: 2 }] },
    ]);
  });

  it('s’arrête après deux corrections, sans perdre un script qui se charge', async () => {
    const wrongModel = `${META}\nreturn agent('x', { model: 'absent' })`;
    const harnesses = [{ id: 'codex', models: ['gpt-a'] }];
    const stubborn = scripted(wrongModel);
    const reply = await buildWorkflowTurn(validateBuilderRequest({ ...direct, harnesses }), stubborn);
    expect(stubborn.calls).toHaveLength(3);
    expect(reply).toMatchObject({ script: wrongModel, message: 'Voilà.', issues: [{ line: 2, message: expect.stringContaining('absent') }] });

    const worse = scripted(wrongModel, 'export const meta =');
    expect(await buildWorkflowTurn(validateBuilderRequest({ ...direct, harnesses }), worse)).toMatchObject({ script: wrongModel });

    const rejected = scripted(`${META}\nreturn agent('x', { dw: { executor: 'gemini' } })`);
    const refused = await buildWorkflowTurn(validateBuilderRequest(direct), rejected);
    expect(rejected.calls).toHaveLength(3);
    expect(refused).not.toHaveProperty('script');
    expect(refused.issues).toMatchObject([{ message: expect.stringContaining('« gemini » inconnu') }]);
  });

  it('signale les réglages que agent() ignorerait et respecte le budget du tour', async () => {
    const executor = scripted(`${META}\nreturn agent('x', { harness: 'codex' })`);
    const reply = await buildWorkflowTurn(validateBuilderRequest(direct), executor, { budget: 5 });
    expect(executor.calls).toHaveLength(1);
    expect(reply).toMatchObject({ script: expect.any(String), issues: [{ message: expect.stringContaining('ignoré à cet endroit') }] });
  });

  it('attribue un agent à chaque harnais nommé en simulation', async () => {
    const content = 'Audit avec Codex, relecture par Claude, synthèse avec Open Code. Pas de Codex pour la fin.';
    const { reply } = await callBuilder({ ...direct, messages: [{ role: 'user', content }], readOnly: true });
    expect(reply.script.match(/executor: "[a-z-]+"/g)).toEqual(['executor: "codex"', 'executor: "claude-code"', 'executor: "opencode"']);
    expect(reply.script.match(/mode: "read-only"/g)).toHaveLength(3);
    const other = await callBuilder({ ...direct, messages: [{ role: 'user', content: 'Sans Codex, avec le modèle claude-sonnet-5-5.' }] });
    expect(other.reply.script).not.toContain('executor');
  });

  it('conserve la cause d’un échec du harnais et d’une attente du fournisseur', async () => {
    const direct = validateBuilderRequest({ ...request, clarify: false });
    const refused = new FakeExecutor({ respond: () => ({ status: 'error', error: { code: 'AUTH', message: 'clé refusée' } }) });
    await expect(buildWorkflowTurn(direct, refused)).rejects.toMatchObject({ code: 'AUTH', message: 'clé refusée' });

    const throttled = new FakeExecutor({ respond: () => ({
      activity: [{ kind: 'notice', level: 'warning', code: 'API_RETRY', message: 'quota épuisé' }], latencyMs: 5_000,
    }) });
    await expect(buildWorkflowTurn(direct, throttled, { timeoutMs: 300 })).rejects.toMatchObject({
      code: 'PROVIDER', message: expect.stringContaining('quota épuisé'),
    });
  });

  it('diffuse un tour en NDJSON, terminé par un seul résultat', async () => {
    const stream = async (value: object, flags: string[] = []) => {
      let stdout = '';
      const code = await main(['builder', '--request', JSON.stringify(value), '--executor', 'fake', '--format', 'ndjson', ...flags], {
        stdout: (text) => { stdout += text; }, stderr: () => {},
      });
      return { code, lines: stdout.trimEnd().split('\n').map((line) => JSON.parse(line)) };
    };
    const { code, lines } = await stream(direct);
    expect(code).toBe(0);
    expect(lines[0]).toEqual({ version: 1, type: 'builder.start' });
    expect(lines.at(-1)).toMatchObject({ version: 1, type: 'builder.result', message: expect.any(String), script: expect.any(String) });
    for (const line of lines.slice(1, -1)) expect(line).toMatchObject({ version: 1, type: 'builder.activity', attempt: 1, activity: { kind: expect.any(String) } });
    expect(await stream({ ...direct, size: 'énorme' })).toMatchObject({
      code: 1, lines: [{ version: 1, type: 'builder.result', error: { code: 'INVALID_ARGUMENT' } }],
    });
  });
});

describe('harnais imposés depuis l’interface', () => {
  const ask = { messages: [{ role: 'user', content: 'Audite le projet puis relis.' }], size: 'small', clarify: false };
  const script = (executor: string) => `${META}\nconst a = await agent("Audite", { label: "Auditer", dw: { executor: "opencode" } });\n`
    + `return await agent("Relis " + a, { label: "Relire"${executor} });`;

  it('valide la liste, accepte les alias et refuse un harnais inconnu', () => {
    expect(validateBuilderRequest({ ...ask, allowedHarnesses: ['claude', 'opencode', 'claude-code'] }).allowedHarnesses)
      .toEqual(['claude-code', 'opencode']);
    for (const allowedHarnesses of [[], ['fake'], ['gemini'], 'codex']) {
      expect(() => validateBuilderRequest({ ...ask, allowedHarnesses })).toThrow('harnais imposés');
    }
  });

  it('dit la règle au Builder et prend un harnais imposé par défaut', async () => {
    const executor = new FakeExecutor({ id: 'codex', respond: () => ({ structured: { message: 'ok', script: '', questions: [] } }) });
    await buildWorkflowTurn(validateBuilderRequest({ ...ask, allowedHarnesses: ['opencode'],
      harnesses: [{ id: 'codex', models: ['gpt-x'] }, { id: 'opencode', models: ['p/m'] }] }), executor);
    const prompt = executor.prompts[0] ?? '';
    expect(prompt).toContain('Harnais imposés par l’utilisateur');
    expect(prompt).toContain('dw.executor: "opencode"');
    expect(prompt).not.toContain('gpt-x');
    expect(prompt).not.toContain('"allowedHarnesses"');
  });

  it('fait corriger un agent sans harnais ou sur un harnais exclu, puis transmet le script corrigé', async () => {
    const answers = [script(''), script(', dw: { executor: "codex" }'), script(', dw: { executor: "opencode" }')];
    const executor = new FakeExecutor({ respond: () => ({ structured: { message: 'Voici.', script: answers.shift()!, questions: [] } }) });
    const progress: BuilderProgress[] = [];
    const reply = await buildWorkflowTurn(validateBuilderRequest({ ...ask, allowedHarnesses: ['opencode'] }), executor,
      { onProgress: (event) => progress.push(event) });
    expect(progress.filter(({ type }) => type === 'repair').map((event) => 'issues' in event ? event.issues[0]?.code : '')).toEqual(['HARNESS_NOT_ALLOWED', 'HARNESS_NOT_ALLOWED']);
    expect(executor.prompts[1]).toContain('ne précise pas son harnais');
    expect(executor.prompts[2]).toContain('« codex » n’a pas été choisi');
    expect(reply.script).toContain('executor: "opencode" } });');
    expect(reply).not.toHaveProperty('issues');
  });

  it('ne transmet jamais un script qui garde un harnais exclu', async () => {
    const executor = new FakeExecutor({ respond: () => ({ structured: { message: 'Voici.', script: script(', dw: { executor: "codex" }'), questions: [] } }) });
    const reply = await buildWorkflowTurn(validateBuilderRequest({ ...ask, allowedHarnesses: ['opencode'] }), executor);
    expect(reply).not.toHaveProperty('script');
    expect(reply.issues).toMatchObject([{ code: 'HARNESS_NOT_ALLOWED', line: 3 }]);
    expect(reply.message).toContain('harnais que tu n’as pas choisi');
  });

  it('respecte le choix dans la simulation', async () => {
    const { reply } = await callBuilder({ ...request, clarify: false, allowedHarnesses: ['codex'] } as typeof request);
    expect(reply.script).toContain('executor: "codex"');
    expect(reply.script).not.toContain('claude-code');
  });
});
