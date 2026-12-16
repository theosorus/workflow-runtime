import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';
import { buildWorkflowTurn, validateBuilderRequest } from '../src/cli/builder.js';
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
    expect(await callBuilder(request, ['--executor', 'codex'])).toMatchObject({ code: 1, reply: { error: { code: 'INVALID_ARGUMENT' } } });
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
});
