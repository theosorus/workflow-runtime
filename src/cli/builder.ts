import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkflowError, createScriptIssue, errorInfo, resolveLanguage, type Diagnostic, type ScriptIssue } from '../errors.js';
import { currentLocale, displayMessage, t, withLocale, type Language, type MessageParams } from '../i18n.js';
import type { PermissionsConfig } from '../executor/authorization.js';
import { addUsage, emptyUsage, type AgentActivity, type Executor } from '../executor/types.js';
import { RunFailedError, runWorkflow, type RunResult } from '../run.js';
import { RunTrace } from '../telemetry/run-trace.js';
import { clip, json, newTraceId, OpenSpan, type Tracer } from '../telemetry/tracer.js';
import { canonicalExecutorId } from '../script/dw-options.js';
import { authoringSkill } from './builder-skill.js';
import { describeProject, isGitRepository } from './builder-project.js';
import { reviewProposal, type BuilderHarness, type ProposalReview } from './builder-review.js';

/** Extra attempts given to the model when its script is refused. */
const MAX_REPAIRS = 2;
/** The prompt asks for one to three questions of two to four choices. Extra ones are dropped, not refused. */
const MAX_QUESTIONS = 3;
const MAX_CHOICES = 4;
/** A catalog can hold hundreds of models: past this, only those the conversation names are listed. */
const MAX_LISTED_MODELS = 60;

const SIZE_GUIDANCE = {
  unrestricted: 'builder.size.unrestricted',
  small: 'builder.size.small',
  medium: 'builder.size.medium',
  large: 'builder.size.large',
} as const;

const turnScript = (tools: string[]) => `export const meta = { name: "workflow-builder", description: ${JSON.stringify(t('builder.turn.metaDescription'))} };
return await agent(args.prompt, {
  label: ${JSON.stringify(t('builder.turn.label'))},
  schema: {
    type: "object",
    properties: {
      message: { type: "string" },
      script: { type: "string" },
      questions: {
        type: "array",
        items: {
          type: "object",
          properties: {
            prompt: { type: "string" },
            choices: { type: "array", items: { type: "string" } },
          },
          required: ["prompt", "choices"],
          additionalProperties: false,
        },
      },
    },
    required: ["message", "script", "questions"],
    additionalProperties: false,
  },
  dw: { permissions: { mode: "read-only", tools: { allow: ${JSON.stringify(tools)} } } },
});`;

/**
 * The Builder designs the workflow, the workflow does the work. With a
 * project folder it may explore the structure (file names), never read the
 * code: diagnosing belongs to the agents it designs.
 */
export const PROJECT_TOOLS = ['glob'] as const;

interface BuilderMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface BuilderRequest {
  messages: BuilderMessage[];
  script?: string;
  size: keyof typeof SIZE_GUIDANCE;
  clarify: boolean;
  /** Structured separately so the simulator never infers a permission from prose. */
  readOnly?: boolean;
  constraints?: string[];
  /** Harnesses the workflow may run on, with the models known for each. */
  harnesses?: BuilderHarness[];
  /**
   * Harnesses the user imposed outside the conversation, for instance with a
   * button. Every agent of the proposal must name one of them: checked on output.
   */
  allowedHarnesses?: string[];
}

export interface BuilderReply {
  version: 1;
  message: string;
  script?: string;
  /** Model that answered, when the harness reports it. */
  model?: string;
  usage: { input: number; output: number };
  issues?: ScriptIssue[];
  warnings?: string[];
  warningDetails?: Diagnostic[];
  questions?: BuilderQuestion[];
}

/** What a turn does before its reply. `attempt` starts at 1 and grows with each repair. */
export type BuilderProgress =
  | { type: 'activity'; attempt: number; activity: AgentActivity }
  | { type: 'repair'; attempt: number; issues: ScriptIssue[] };

interface BuilderQuestion {
  prompt: string;
  choices: string[];
}

function asRecord(raw: unknown): Record<string, unknown> | undefined {
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined;
}

export function validateBuilderRequest(raw: unknown, locale: Language = currentLocale()): BuilderRequest {
  return withLocale(resolveLanguage(locale), () => validateBuilderRequestLocalized(raw));
}

function validateBuilderRequestLocalized(raw: unknown): BuilderRequest {
  const request = asRecord(raw);
  if (!request) throw invalid('La requête du builder doit être un objet JSON.', 'builder.requestObject');
  const { messages, script, size, clarify, readOnly, constraints, harnesses, allowedHarnesses } = request;
  if (!Array.isArray(messages) || messages.length === 0) throw invalid('La conversation doit contenir une demande.', 'builder.requestMessages');
  const transcript = messages.map((raw: unknown): BuilderMessage => {
    const { role, content } = asRecord(raw) ?? {};
    if ((role !== 'user' && role !== 'assistant') || typeof content !== 'string' || !content.trim()) {
      throw invalid('Chaque message doit contenir un rôle user ou assistant et un texte non vide.', 'builder.message');
    }
    return { role, content };
  });
  if (transcript.at(-1)?.role !== 'user') throw invalid('Le dernier message doit être une demande de l’utilisateur.', 'builder.lastUser');
  if (typeof size !== 'string' || !Object.hasOwn(SIZE_GUIDANCE, size)) {
    throw invalid('Choisis une directive de taille parmi unrestricted, small, medium et large.', 'builder.size');
  }
  if (typeof clarify !== 'boolean') throw invalid('La demande de clarification doit être un booléen.', 'builder.clarify');
  if (readOnly !== undefined && typeof readOnly !== 'boolean') throw invalid('La demande de lecture seule doit être un booléen.', 'builder.readOnly');
  if (script !== undefined && typeof script !== 'string') throw invalid('Le script courant doit être une chaîne de caractères.', 'builder.script');
  if (constraints !== undefined && (!Array.isArray(constraints) || !constraints.every((item) => typeof item === 'string'))) {
    throw invalid('Les contraintes doivent être une liste de chaînes de caractères.', 'builder.constraints');
  }
  return {
    messages: transcript,
    size: size as BuilderRequest['size'],
    clarify,
    ...(readOnly === undefined ? {} : { readOnly }),
    ...(script === undefined ? {} : { script }),
    ...(constraints === undefined ? {} : { constraints }),
    ...(harnesses === undefined ? {} : { harnesses: validateHarnesses(harnesses) }),
    ...(allowedHarnesses === undefined ? {} : { allowedHarnesses: validateAllowed(allowedHarnesses) }),
  };
}

const WORKFLOW_HARNESSES = ['claude-code', 'codex', 'opencode'];

function validateAllowed(raw: unknown): string[] {
  const refuse = () => invalid(`Les harnais imposés doivent être une liste non vide parmi ${WORKFLOW_HARNESSES.join(', ')}.`, 'builder.allowed', { harnesses: WORKFLOW_HARNESSES.join(', ') });
  if (!Array.isArray(raw) || raw.length === 0 || !raw.every((id) => typeof id === 'string')) throw refuse();
  const ids = [...new Set(raw.map((id: string) => canonicalExecutorId(id.trim())))];
  if (!ids.every((id) => WORKFLOW_HARNESSES.includes(id))) throw refuse();
  return ids;
}

function validateHarnesses(raw: unknown): BuilderHarness[] {
  const refuse = () => invalid('Les harnais disponibles doivent être une liste { id, models?, defaultModel? } sans doublon.', 'builder.harnesses');
  if (!Array.isArray(raw)) throw refuse();
  const seen = new Set<string>();
  return raw.map((item: unknown): BuilderHarness => {
    const { id, models, defaultModel } = asRecord(item) ?? {};
    if (typeof id !== 'string' || !id.trim() || seen.has(canonicalExecutorId(id))) throw refuse();
    if (models !== undefined && (!Array.isArray(models) || !models.every((model) => typeof model === 'string' && model !== ''))) throw refuse();
    if (defaultModel !== undefined && (typeof defaultModel !== 'string' || defaultModel === '')) throw refuse();
    seen.add(canonicalExecutorId(id));
    return {
      id: canonicalExecutorId(id),
      ...(models === undefined ? {} : { models: [...models as string[]] }),
      ...(defaultModel === undefined ? {} : { defaultModel }),
    };
  });
}

function invalid(message: string, messageKey: string, params: MessageParams = {}): WorkflowError {
  return new WorkflowError('INVALID_ARGUMENT', message, { messageKey, params });
}

export interface BuilderTurnOptions {
  model?: string;
  budget?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: (progress: BuilderProgress) => void;
  cwd?: string;
  locale?: Language;
  /** Sends the turn's trace (D25). `sessionId` groups the turns of one conversation. */
  trace?: { tracer: Tracer; sessionId?: string };
}

/** Runs one authoring turn. Ownership of the executor transfers to this invocation. */
export async function buildWorkflowTurn(request: BuilderRequest, executor: Executor, options: BuilderTurnOptions = {}): Promise<BuilderReply> {
  const locale = options.locale === undefined ? currentLocale() : resolveLanguage(options.locale);
  return withLocale(locale, async () => {
    const turn = options.trace === undefined ? undefined : openTurn(request, executor.id, options, options.trace.sessionId);
    try {
      const reply = await buildWorkflowTurnLocalized(request, executor, options, turn);
      if (turn) closeTurn(turn, options.trace!.tracer, { reply });
      return reply;
    } catch (error) {
      if (turn) closeTurn(turn, options.trace!.tracer, { error });
      throw error;
    }
  });
}

/** Root span of a turn: the user's last message in, the reply out. Each model call is a child. */
function openTurn(request: BuilderRequest, executorId: string, options: BuilderTurnOptions, sessionId: string | undefined): OpenSpan {
  const last = request.messages.findLast((message) => message.role === 'user')?.content ?? '';
  return new OpenSpan(newTraceId(), t('builder.turn.label'), Date.now(), {
    'openinference.span.kind': 'CHAIN',
    ...(sessionId === undefined ? {} : { 'session.id': sessionId }),
    'input.value': clip(last),
    'input.mime_type': 'text/plain',
    'dw.executor': executorId,
    metadata: json({
      executor: executorId,
      model: options.model,
      size: request.size,
      clarify: request.clarify,
      readOnly: request.readOnly,
      messages: request.messages.length,
      project: options.cwd,
      editsScript: request.script !== undefined && request.script.trim() !== '',
      allowedHarnesses: request.allowedHarnesses,
    }),
  });
}

function closeTurn(turn: OpenSpan, tracer: Tracer, outcome: { reply: BuilderReply } | { error: unknown }): void {
  try {
    if ('reply' in outcome) {
      const { reply } = outcome;
      const text = json({ message: reply.message, script: reply.script, questions: reply.questions, issues: reply.issues, warnings: reply.warnings });
      if (text !== undefined) Object.assign(turn.attributes, { 'output.value': text, 'output.mime_type': 'application/json' });
      if (reply.model !== undefined) turn.attributes['llm.model_name'] = reply.model;
      turn.attributes['dw.issues'] = reply.issues?.length ?? 0;
      turn.status = { code: 'ok' };
    } else {
      const info = errorInfo(outcome.error);
      const message = displayMessage(info);
      turn.status = { code: 'error', message };
      turn.event('exception', Date.now(), { 'exception.type': info.code ?? info.name, 'exception.message': message });
    }
    turn.end(tracer, Date.now());
  } catch {
    // A trace never changes the outcome of a turn.
  }
}

async function buildWorkflowTurnLocalized(request: BuilderRequest, executor: Executor, options: BuilderTurnOptions, turn?: OpenSpan): Promise<BuilderReply> {
  const { model, budget, timeoutMs, signal, onProgress, cwd: project } = options;
  const cwd = project ?? await mkdtemp(join(tmpdir(), 'dw-builder-'));
  const deadline = timeoutMs === undefined ? undefined : Date.now() + timeoutMs;
  const warnings = new Map<string, Diagnostic>();
  const usage = emptyUsage();
  const permissionsConfig: PermissionsConfig = { executors: { [executor.id]: model === undefined
    ? { enabled: true, models: '*' } : { enabled: true, models: [model], defaultModel: model } } };

  const ask = async (prompt: string, attempt: number): Promise<RunResult> => {
    const remaining = deadline === undefined ? undefined : Math.max(1, deadline - Date.now());
    let waiting: string | undefined;
    const trace = turn === undefined || options.trace === undefined ? undefined
      : new RunTrace(options.trace.tracer, { parent: turn, runSpan: false, ...(options.trace.sessionId === undefined ? {} : { sessionId: options.trace.sessionId }) });
    try {
      const run = await runWorkflow({
        ...(trace === undefined ? {} : { trace }),
        script: turnScript(project === undefined ? [] : [...PROJECT_TOOLS]),
        args: { prompt },
        executors: [executor],
        defaultExecutor: executor.id,
        permissionsConfig,
        maxAgents: 1,
        cwd,
        locale: currentLocale(),
        ...(budget === undefined ? {} : { budget: budget - usage.output }),
        ...(remaining === undefined ? {} : { timeoutMs: remaining }),
        ...(signal === undefined ? {} : { signal }),
        onEvent(event) {
          if (event.type === 'permission.gap') warnings.set(event.message, event);
          if (event.type !== 'agent.activity') return;
          const { activity } = event;
          if (activity.kind === 'notice' && activity.code === 'API_RETRY') waiting = activity.message;
          else if (activity.kind !== 'notice') waiting = undefined;
          onProgress?.({ type: 'activity', attempt, activity });
        },
      });
      addUsage(usage, run.usage);
      return run;
    } catch (error) {
      if (error instanceof RunFailedError) {
        addUsage(usage, error.usage);
        // A provider that keeps refusing ends as a timeout, which hides the reason.
        if (error.code === 'RUN_TIMEOUT' && waiting !== undefined) {
          throw new WorkflowError('PROVIDER', `Le fournisseur n’a pas répondu à temps. ${waiting}`, {
            cause: error,
            messageKey: 'builder.providerTimeout',
            params: { message: waiting },
          });
        }
      }
      throw error;
    } finally {
      trace?.finish();
    }
  };

  try {
    const [overview, git] = project === undefined ? [undefined, undefined]
      : await Promise.all([describeProject(project), isGitRepository(project)]);
    const prompt = turnPrompt(request, executor.id, project === undefined ? undefined : { root: project, overview: overview ?? '' });
    let run: RunResult;
    try {
      run = await ask(prompt, 1);
    } catch (error) {
      // A light model sometimes misses the format once. Say what was wrong and ask again.
      if (!(error instanceof RunFailedError) || error.code !== 'STRUCTURED_OUTPUT' || signal?.aborted
        || (deadline !== undefined && Date.now() >= deadline)) throw error;
      const problem = error.message.split('returned no valid structured output: ').at(-1) ?? error.message;
      onProgress?.({ type: 'repair', attempt: 2, issues: [createScriptIssue('STRUCTURED_OUTPUT', problem)] });
      run = await ask(`${prompt}\n\n${t('builder.prompt.correction')}\n${t('builder.prompt.badFormat', { problem })}\n`
        + t('builder.prompt.badFormatAnswer'), 2);
    }
    let answer = readAnswer(run);
    if (!answer) {
      // Keep the cause reported by the harness (AUTH, USAGE_LIMIT...): the client
      // can then say what to do instead of showing a schema failure.
      const cause = run.agents[0]?.error;
      throw new WorkflowError((cause?.code ?? 'STRUCTURED_OUTPUT') as WorkflowError['code'],
        cause?.message ?? 'Le builder n’a pas produit de réponse exploitable.', {
          ...(cause?.messageKey === undefined ? { messageKey: 'builder.noAnswer' } : { messageKey: cause.messageKey }),
          ...(cause?.params === undefined ? {} : { params: cause.params }),
          origin: cause?.origin ?? 'runtime',
        });
    }
    const { questions, questioned } = answer;
    const review = (source: string) => reviewProposal(source, request.harnesses ?? [], executor.id === 'fake' ? undefined : executor.id,
      request.allowedHarnesses, git === undefined ? undefined : { git });
    let proposal: ProposalReview | undefined = answer.script.trim() && !questioned ? review(answer.script) : undefined;

    for (let attempt = 2; proposal && proposal.issues.length > 0 && attempt <= MAX_REPAIRS + 1; attempt++) {
      if (budget !== undefined && usage.output >= budget) break;
      if (deadline !== undefined && Date.now() >= deadline) break;
      onProgress?.({ type: 'repair', attempt, issues: proposal.issues });
      let next: RunResult;
      try {
        next = await ask(repairPrompt(prompt, answer, proposal.issues), attempt);
      } catch (error) {
        // The first proposal is still worth returning, with its diagnostics.
        if (signal?.aborted) throw error;
        break;
      }
      const corrected = readAnswer(next);
      if (!corrected?.script.trim() || corrected.questioned) break;
      const checked = review(corrected.script);
      // Never trade a script that loads for one that does not.
      if (proposal.script !== undefined && checked.script === undefined) break;
      run = next;
      answer = corrected;
      proposal = checked;
    }

    const used = run.agents[0]?.harness?.model;
    // A harness the user excluded would be allowed at launch by the script itself: never hand it over.
    const forbidden = proposal?.issues.some((issue) => issue.code === 'HARNESS_NOT_ALLOWED') === true;
    if (proposal && forbidden) proposal = { issues: proposal.issues };
    const refused = proposal !== undefined && proposal.script === undefined;
    return {
      version: 1,
      message: answer.message + (forbidden ? `\n\n${t('builder.forbiddenNotice')}`
        : refused ? `\n\n${t('builder.refusedNotice')}` : ''),
      usage: { input: usage.input, output: usage.output },
      ...(used === undefined ? {} : { model: used }),
      ...(questions.length ? { questions } : {}),
      ...(warnings.size > 0 ? { warnings: [...warnings.keys()], warningDetails: [...warnings.values()] } : {}),
      ...(proposal?.script === undefined ? {} : { script: proposal.script }),
      ...(proposal && proposal.issues.length > 0 ? { issues: proposal.issues } : {}),
    };
  } finally {
    await executor.close?.().catch(() => undefined);
    if (project === undefined) await rm(cwd, { recursive: true, force: true });
  }
}

interface BuilderAnswer {
  message: string;
  script: string;
  questions: BuilderQuestion[];
  /** The model asked something, even if no question was usable: its script is only a draft. */
  questioned: boolean;
}

function readAnswer(run: RunResult): BuilderAnswer | undefined {
  const reply = asRecord(run.result);
  const message = reply?.['message'];
  const script = reply?.['script'];
  const raw = reply?.['questions'];
  if (typeof message !== 'string' || !message.trim() || typeof script !== 'string' || !Array.isArray(raw)) return undefined;
  const questions = (raw as BuilderQuestion[]).flatMap(({ prompt, choices }) => {
    const unique = [...new Set(choices.map((choice) => choice.trim()).filter(Boolean))].slice(0, MAX_CHOICES);
    return prompt.trim() && unique.length >= 2 ? [{ prompt: prompt.trim(), choices: unique }] : [];
  }).slice(0, MAX_QUESTIONS);
  return { message, script, questions, questioned: raw.length > 0 };
}

function turnPrompt({ harnesses, allowedHarnesses: allowed, ...context }: BuilderRequest, executorId: string, project?: { root: string; overview: string }): string {
  const clarification = context.clarify && context.messages.length === 1 ? `${t('builder.prompt.clarification')}\n\n` : '';
  const fallback = allowed === undefined || allowed.includes(executorId) ? executorId : allowed[0];
  const routing = fallback === 'fake' ? '' : `${t('builder.prompt.routing', { harness: JSON.stringify(fallback) })}\n\n`;
  const imposed = allowed === undefined ? '' : `${t('builder.prompt.imposed', {
    harnesses: allowed.map((id) => JSON.stringify(id)).join(', '),
  })}\n${allowed.length > 1 ? `${t('builder.prompt.imposedMultiple')}\n` : ''}`;
  const folder = project === undefined ? '' : `${t('builder.prompt.project', {
    root: project.root,
    overview: project.overview,
  })}\n\n`;
  const access = context.readOnly ? `${t('builder.prompt.readOnly')}\n\n` : '';
  return `${authoringSkill(currentLocale())}\n\n${t('builder.language', { locale: currentLocale() })}\n\n${t('builder.prompt.sizeLabel')}\n${t(SIZE_GUIDANCE[context.size])}\n\n`
    + `${folder}${clarification}${imposed}${describeHarnesses(harnesses?.filter(({ id }) => allowed === undefined || allowed.includes(id)), context.messages)}`
    + `${routing}${access}${t('builder.prompt.contextLabel')}\n${JSON.stringify(context)}`;
}

function describeHarnesses(harnesses: BuilderHarness[] | undefined, messages: BuilderMessage[]): string {
  if (!harnesses?.length) return '';
  const words = new Set(messages.filter(({ role }) => role === 'user')
    .flatMap(({ content }) => content.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((word) => word.length > 2));
  const lines = harnesses.map(({ id, models = [], defaultModel }) => {
    const mentioned = (model: string) => (model.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).some((part) => words.has(part));
    const listed = models.length <= MAX_LISTED_MODELS ? models
      : [...models.filter(mentioned), ...models.filter((model) => !mentioned(model))].slice(0, MAX_LISTED_MODELS);
    const details = [
      ...(defaultModel === undefined ? [] : [t('builder.prompt.defaultModel', { model: defaultModel })]),
      ...(listed.length === 0 ? [] : [`${t('builder.prompt.models', { models: listed.join(', ') })}${listed.length < models.length ? ` ${t('builder.prompt.moreModels', { count: models.length - listed.length })}` : ''}`]),
    ];
    return `- ${id}${details.length ? ` · ${details.join(' · ')}` : ''}`;
  });
  return `${t('builder.prompt.harnessesTitle')}\n${lines.join('\n')}\n\n`;
}

function repairPrompt(prompt: string, { message, script }: BuilderAnswer, issues: ScriptIssue[]): string {
  const problems = issues.map((issue) => `- ${issue.line === undefined ? '' : `${t('builder.prompt.line', { line: issue.line })} · `}${displayMessage(issue)}`);
  return `${prompt}\n\n${t('builder.prompt.correction')}\n${t('builder.prompt.repairIntro', { problems: problems.join('\n') })}\n\n`
    + `${t('builder.prompt.repairAnswer')}\n\n${t('builder.prompt.proposalLabel')}\n${JSON.stringify({ message, script })}`;
}
