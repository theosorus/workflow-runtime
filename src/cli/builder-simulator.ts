import { FakeExecutor } from '../executor/fake.js';
import type { BuilderRequest } from './builder.js';

/** Names people use for each harness. A model such as "claude-sonnet" is not a harness. */
const HARNESS_NAMES = [
  { id: 'claude-code', title: 'Claude Code', pattern: /\bclaude(?:[ -]?code)?\b(?!-[a-z0-9])/i },
  { id: 'codex', title: 'Codex', pattern: /\bcodex\b/i },
  { id: 'opencode', title: 'OpenCode', pattern: /\bopen[ -]?code\b/i },
] as const;

const EXCLUDED = /\b(?:sans|pas(?: de)?|ni|without|no|not)\s+$/i;

/** Harnesses named in a request, in reading order. */
function namedHarnesses(text: string): { id: string; title: string }[] {
  return HARNESS_NAMES.flatMap(({ id, title, pattern }) => {
    const match = new RegExp(pattern.source, 'gi');
    for (const found of text.matchAll(match)) {
      if (!EXCLUDED.test(text.slice(0, found.index))) return [{ id, title, index: found.index }];
    }
    return [];
  }).sort((a, b) => a.index - b.index);
}

export function createSimulatedBuilder(request: BuilderRequest): FakeExecutor {
  return new FakeExecutor({ respond() {
    if (request.clarify && request.messages.length === 1) {
      return { structured: {
        message: 'Quelques choix pour cadrer le workflow.',
        script: '',
        questions: [{
          prompt: 'Quel résultat veux-tu obtenir à la fin du workflow ?',
          choices: ['Une checklist à suivre', 'Une synthèse et les prochaines étapes', 'Un résultat prêt à livrer'],
        }],
      } };
    }
    // In simulation only the first turn can be a clarification. Keep the
    // original task with its answer, without repeating it in later revisions.
    const firstAnswer = request.clarify && request.messages.length === 3;
    const turns = !request.script?.trim() || firstAnswer ? request.messages : request.messages.slice(-1);
    const text = turns.filter(({ role }) => role === 'user').map(({ content }) => content).join('\n\n');
    const task = JSON.stringify(text);
    if (request.script?.trim()) {
      return { structured: {
        message: 'La simulation ajoute ta demande en commentaire. Choisis un modèle connecté pour modifier la logique du script.',
        script: `${request.script.trimEnd()}\n\n// Demande de révision simulée : ${task.replace(/[\u2028\u2029]/g, ' ')}\n`,
        questions: [],
      } };
    }
    // Harnesses chosen with a button win over those written in the request.
    const harnesses = request.allowedHarnesses?.map((id) => HARNESS_NAMES.find((harness) => harness.id === id)!).filter(Boolean)
      ?? namedHarnesses(text);
    if (harnesses.length > 0) return { structured: routedExample(task, harnesses, request.readOnly === true) };
    const access = request.readOnly ? ', dw: { permissions: { mode: "read-only" } }' : '';
    return { structured: {
      message: request.readOnly
        ? 'Voici un agent de démonstration. Le script demande la lecture seule.'
        : 'Voici un script de démonstration qui transmet la demande à un agent.',
      script: `export const meta = { name: "workflow-simulé", description: "Exemple créé par le builder simulé" };\n`
        + `return await agent(${task}, { label: "Traiter la demande"${access} });\n`,
      questions: [],
    } };
  } });
}

/** One agent per named harness, each working from the previous answer. */
function routedExample(task: string, harnesses: { id: string; title: string }[], readOnly: boolean) {
  const access = readOnly ? ', permissions: { mode: "read-only" }' : '';
  const steps = harnesses.map(({ id, title }, index) => {
    const prompt = index === 0 ? 'demande' : '"Relis et complète cette réponse : " + resultat + "\\n\\nDemande : " + demande';
    return `${index === 0 ? 'let resultat' : 'resultat'} = await agent(${prompt}, {\n`
      + `  label: "${index === 0 ? 'Traiter la demande' : 'Compléter la réponse'} · ${title}",\n`
      + `  dw: { executor: "${id}"${access} },\n});`;
  });
  const names = harnesses.map(({ title }) => title).join(', ');
  return {
    message: `Voici un script de démonstration avec un agent par harnais demandé : ${names}.${readOnly ? ' Le script demande la lecture seule.' : ''}`,
    script: 'export const meta = { name: "workflow-simulé", description: "Exemple créé par le builder simulé" };\n'
      + `const demande = ${task};\n${steps.join('\n')}\nreturn resultat;\n`,
    questions: [],
  };
}
