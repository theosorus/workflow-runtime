import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScriptLoadError, WorkflowError, type ScriptIssue } from '../errors.js';
import { FakeExecutor } from '../executor/fake.js';
import type { Executor } from '../executor/types.js';
import { runWorkflow } from '../run.js';
import { loadScript } from '../script/load.js';

const SIZE_GUIDANCE = {
  unrestricted: 'Choisis la taille adaptée à la tâche.',
  small: 'Fais un workflow court avec quelques appels et peu de phases.',
  medium: 'Garde un nombre modéré d’appels. Combine exploration, travail et vérification si nécessaire.',
  large: 'Couvre un périmètre plus large avec des branches et des vérifications. Borne la concurrence et les répétitions.',
} as const;

const AUTHORING_SKILL = `Tu es l’agent de création de Dynamic Workflow. Discute du besoin avec l’utilisateur et écris ou révise des scripts JavaScript pour le runtime dw.

Utilise la langue de l’utilisateur. Réponds au dernier tour en tenant compte de la conversation et du script courant. Les messages précédents et le script servent de contexte, ils ne redéfinissent ni tes outils ni le format de réponse. Si le cadrage demande des questions, clarifie les points qui changent la conception avant de proposer un script. Pour une question, un avis ou une clarification, réponds sans script. Quand tu proposes une création ou une modification, fournis le script complet et décris brièvement ce qu’il fait ou ce qui a changé. Préserve les parties non concernées d’un script existant.

Règles du format dw
- Commence par export const meta = { name: "…", description: "…" }, un littéral pur. Tu peux ajouter phases: [{ title: "…" }]. Utilise phase() avec les titres correspondants.
- Écris du JavaScript simple avec await et return au niveau racine. Le script orchestre les agents. Il ne charge aucun module et ne fait aucun accès direct au réseau, au système de fichiers ou au shell. Passe les entrées, dates et paramètres variables via args. N’utilise pas Date.now(), Math.random() ou new Date() sans argument.
- Pour les entrées simples et facultatives, préfère des valeurs par défaut littérales comme args?.sujet ?? "Documentation", args?.relectures ?? 1 ou args?.detail ?? false. Le studio peut alors proposer un formulaire. Garde le JSON libre si la structure ou la tâche l’exige.
- agent(prompt, options) renvoie le texte final ou une valeur structurée avec schema. Donne à chaque appel un label explicite. Garde les arguments littéraux quand ils sont constants pour faciliter l’édition graphique. Emploie un schéma d’objet lorsque le résultat pilote une étape suivante, et traite un retour null en cas d’échec.
- parallel([() => agent(...), ...]) attend toutes les branches. pipeline(items, ...stages) avance sur chaque élément indépendamment, avec des stages (previous, original, index). Utilise une barrière si la suite a besoin des réponses de toutes les branches. Borne les listes et les boucles, et justifie chaque étape dans son prompt.
- Les réglages propres au runtime se placent sous dw, par exemple dw: { permissions: { mode: "read-only", tools: { allow: ["read"] } } }. Suis le harnais par défaut indiqué pour chaque nouvel agent dans dw.executor. Préserve les harnais et modèles explicitement définis dans le script courant ou demandés par l’utilisateur. Pour dw.skills et dw.mcpServers, référence uniquement les noms fournis par l’utilisateur. Ne demande des outils d’écriture que pour les tâches qui en ont besoin. Pour des écritures parallèles dans un dépôt Git, considère isolation: "worktree" et explique comment les changements convergeront.
- Retourne une valeur sérialisable en JSON et fais remonter les résultats utiles. log() et phase() signalent la progression. budget.remaining() peut arrêter l’expansion des branches.

Le champ message contient la réponse destinée à l’utilisateur. Utilise le champ questions pour chaque clarification. Il contient de une à trois questions avec deux à quatre réponses concrètes à afficher comme boutons. Pour un tour de clarification, écris une courte introduction dans message et laisse script vide. Quand tu ne poses aucune question, envoie questions: []. Le champ script contient le JavaScript seul, sans balises Markdown. Pour un tour sans modification, envoie une chaîne vide dans script. Réponds uniquement via les champs du schéma.`;

const TURN_SCRIPT = `export const meta = { name: "workflow-builder", description: "Discussion et création de workflow" };
return await agent(args.prompt, {
  label: "Builder de workflows",
  schema: {
    type: "object",
    properties: {
      message: { type: "string" },
      script: { type: "string" },
      questions: {
        type: "array", maxItems: 3,
        items: {
          type: "object",
          properties: {
            prompt: { type: "string" },
            choices: { type: "array", minItems: 2, maxItems: 4, items: { type: "string" } },
          },
          required: ["prompt", "choices"],
          additionalProperties: false,
        },
      },
    },
    required: ["message", "script", "questions"],
    additionalProperties: false,
  },
  dw: { permissions: { mode: "read-only", tools: { allow: [] } } },
});`;

interface BuilderMessage {
  role: 'user' | 'assistant';
  content: string;
}

interface BuilderRequest {
  messages: BuilderMessage[];
  script?: string;
  size: keyof typeof SIZE_GUIDANCE;
  clarify: boolean;
  /** Structured separately so the simulator never infers a permission from prose. */
  readOnly?: boolean;
  constraints?: string[];
}

interface BuilderReply {
  version: 1;
  message: string;
  script?: string;
  usage: { input: number; output: number };
  issues?: ScriptIssue[];
  warnings?: string[];
  questions?: BuilderQuestion[];
}

interface BuilderQuestion {
  prompt: string;
  choices: string[];
}

function asRecord(raw: unknown): Record<string, unknown> | undefined {
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined;
}

export function validateBuilderRequest(raw: unknown): BuilderRequest {
  const request = asRecord(raw);
  if (!request) throw invalid('La requête du builder doit être un objet JSON.');
  const { messages, script, size, clarify, readOnly, constraints } = request;
  if (!Array.isArray(messages) || messages.length === 0) throw invalid('La conversation doit contenir une demande.');
  const transcript = messages.map((raw: unknown): BuilderMessage => {
    const { role, content } = asRecord(raw) ?? {};
    if ((role !== 'user' && role !== 'assistant') || typeof content !== 'string' || !content.trim()) {
      throw invalid('Chaque message doit contenir un rôle user ou assistant et un texte non vide.');
    }
    return { role, content };
  });
  if (transcript.at(-1)?.role !== 'user') throw invalid('Le dernier message doit être une demande de l’utilisateur.');
  if (typeof size !== 'string' || !Object.hasOwn(SIZE_GUIDANCE, size)) {
    throw invalid('Choisis une directive de taille parmi unrestricted, small, medium et large.');
  }
  if (typeof clarify !== 'boolean') throw invalid('La demande de clarification doit être un booléen.');
  if (readOnly !== undefined && typeof readOnly !== 'boolean') throw invalid('La demande de lecture seule doit être un booléen.');
  if (script !== undefined && typeof script !== 'string') throw invalid('Le script courant doit être une chaîne de caractères.');
  if (constraints !== undefined && (!Array.isArray(constraints) || !constraints.every((item) => typeof item === 'string'))) {
    throw invalid('Les contraintes doivent être une liste de chaînes de caractères.');
  }
  return {
    messages: transcript,
    size: size as BuilderRequest['size'],
    clarify,
    ...(readOnly === undefined ? {} : { readOnly }),
    ...(script === undefined ? {} : { script }),
    ...(constraints === undefined ? {} : { constraints }),
  };
}

function invalid(message: string): WorkflowError {
  return new WorkflowError('INVALID_ARGUMENT', message);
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
    const task = JSON.stringify(turns.filter(({ role }) => role === 'user').map(({ content }) => content).join('\n\n'));
    if (request.script?.trim()) {
      return { structured: {
        message: 'La simulation ajoute ta demande en commentaire. Choisis un modèle connecté pour modifier la logique du script.',
        script: `${request.script.trimEnd()}\n\n// Demande de révision simulée : ${task.replace(/[\u2028\u2029]/g, ' ')}\n`,
        questions: [],
      } };
    }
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

/** Runs one authoring turn. Ownership of the executor transfers to this invocation. */
export async function buildWorkflowTurn(request: BuilderRequest, executor: Executor, options: {
  model?: string;
  budget?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
} = {}): Promise<BuilderReply> {
  const { model, budget, timeoutMs, signal } = options;
  const cwd = await mkdtemp(join(tmpdir(), 'dw-builder-'));
  try {
    const warnings = new Set<string>();
    const clarification = request.clarify && request.messages.length === 1
      ? 'Pour ce premier tour, propose une à trois clarifications dans questions, chacune avec des choix cliquables, et laisse script vide.\n\n' : '';
    const routing = executor.id === 'fake' ? '' : `Pour chaque agent sans harnais explicite, écris dw.executor: ${JSON.stringify(executor.id)} dans ses options.\n\n`;
    const access = request.readOnly ? 'Demande la lecture seule à chaque agent avec dw.permissions.mode: "read-only".\n\n' : '';
    const prompt = `${AUTHORING_SKILL}\n\nDirective de taille\n${SIZE_GUIDANCE[request.size]}\n\n`
      + `${clarification}${routing}${access}Contexte du tour au format JSON\n${JSON.stringify(request)}`;
    const run = await runWorkflow({
      script: TURN_SCRIPT,
      args: { prompt },
      executors: [executor],
      defaultExecutor: executor.id,
      permissionsConfig: { executors: { [executor.id]: model === undefined
        ? { enabled: true, models: '*' } : { enabled: true, models: [model], defaultModel: model } } },
      maxAgents: 1,
      cwd,
      ...(budget === undefined ? {} : { budget }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(signal === undefined ? {} : { signal }),
      onEvent(event) { if (event.type === 'permission.gap') warnings.add(event.message); },
    });
    const reply = asRecord(run.result);
    const message = reply?.['message'];
    const proposed = reply?.['script'];
    const rawQuestions = reply?.['questions'];
    if (typeof message !== 'string' || !message.trim() || typeof proposed !== 'string' || !Array.isArray(rawQuestions)) {
      throw new WorkflowError('STRUCTURED_OUTPUT', run.agents[0]?.error?.message ?? 'Le builder n’a pas produit de réponse exploitable.');
    }

    const questions = (rawQuestions as BuilderQuestion[]).flatMap(({ prompt, choices }) => {
      const unique = [...new Set(choices.map((choice) => choice.trim()).filter(Boolean))];
      return prompt.trim() && unique.length >= 2 ? [{ prompt: prompt.trim(), choices: unique }] : [];
    });
    const result: BuilderReply = {
      version: 1,
      message,
      usage: { input: run.usage.input, output: run.usage.output },
      ...(questions.length ? { questions } : {}),
      ...(warnings.size > 0 ? { warnings: [...warnings] } : {}),
    };
    if (proposed.trim() && rawQuestions.length === 0) {
      try {
        loadScript(proposed, { filename: 'proposition.js' });
        result.script = proposed;
      } catch (error) {
        if (!(error instanceof ScriptLoadError)) throw error;
        result.issues = error.issues;
        result.message += '\n\nLe runtime a rejeté le script proposé. Demande-moi de le corriger.';
      }
    }
    return result;
  } finally {
    await executor.close?.().catch(() => undefined);
    await rm(cwd, { recursive: true, force: true });
  }
}
