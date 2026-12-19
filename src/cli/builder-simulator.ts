import { FakeExecutor } from '../executor/fake.js';
import { currentLocale, t, type Language } from '../i18n.js';
import type { BuilderRequest } from './builder.js';

const HARNESS_NAMES = [
  { id: 'claude-code', title: 'Claude Code', pattern: /\bclaude(?:[ -]?code)?\b(?!-[a-z0-9])/i },
  { id: 'codex', title: 'Codex', pattern: /\bcodex\b/i },
  { id: 'opencode', title: 'OpenCode', pattern: /\bopen[ -]?code\b/i },
] as const;

const EXCLUDED = /\b(?:sans|pas(?: de)?|ni|without|no|not)\s+$/i;

function namedHarnesses(text: string): { id: string; title: string }[] {
  return HARNESS_NAMES.flatMap(({ id, title, pattern }) => {
    const match = new RegExp(pattern.source, 'gi');
    for (const found of text.matchAll(match)) {
      if (!EXCLUDED.test(text.slice(0, found.index))) return [{ id, title, index: found.index }];
    }
    return [];
  }).sort((a, b) => a.index - b.index);
}

export function createSimulatedBuilder(request: BuilderRequest, locale: Language = currentLocale()): FakeExecutor {
  return new FakeExecutor({ respond() {
    if (request.clarify && request.messages.length === 1) {
      return { structured: {
        message: t('builder.sim.clarifyMessage', {}, locale),
        script: '',
        questions: [{
          prompt: t('builder.sim.clarifyPrompt', {}, locale),
          choices: [
            t('builder.sim.choice.checklist', {}, locale),
            t('builder.sim.choice.summary', {}, locale),
            t('builder.sim.choice.deliverable', {}, locale),
          ],
        }],
      } };
    }
    const firstAnswer = request.clarify && request.messages.length === 3;
    const turns = !request.script?.trim() || firstAnswer ? request.messages : request.messages.slice(-1);
    const text = turns.filter(({ role }) => role === 'user').map(({ content }) => content).join('\n\n');
    const task = JSON.stringify(text);
    if (request.script?.trim()) {
      return { structured: {
        message: t('builder.sim.revisionMessage', {}, locale),
        script: `${request.script.trimEnd()}\n\n// ${t('builder.sim.revisionComment', {}, locale)} : ${task.replace(/[\u2028\u2029]/g, ' ')}\n`,
        questions: [],
      } };
    }
    const harnesses = request.allowedHarnesses?.map((id) => HARNESS_NAMES.find((harness) => harness.id === id)!).filter(Boolean)
      ?? namedHarnesses(text);
    if (harnesses.length > 0) return { structured: routedExample(task, harnesses, request.readOnly === true, locale) };
    const access = request.readOnly ? ', dw: { permissions: { mode: "read-only" } }' : '';
    return { structured: {
      message: request.readOnly
        ? t('builder.sim.readOnlyMessage', {}, locale)
        : t('builder.sim.defaultMessage', {}, locale),
      script: `export const meta = { name: ${JSON.stringify(t('builder.sim.metaName', {}, locale))}, description: ${JSON.stringify(t('builder.sim.metaDescription', {}, locale))} };\n`
        + `return await agent(${task}, { label: ${JSON.stringify(t('builder.sim.label', {}, locale))}${access} });\n`,
      questions: [],
    } };
  } });
}

function routedExample(task: string, harnesses: { id: string; title: string }[], readOnly: boolean, locale: Language) {
  const access = readOnly ? ', permissions: { mode: "read-only" }' : '';
  const requestName = t('builder.sim.requestVariable', {}, locale);
  const resultName = t('builder.sim.resultVariable', {}, locale);
  const steps = harnesses.map(({ id, title }, index) => {
    const prompt = index === 0 ? requestName : `${JSON.stringify(t('builder.sim.reviewContinuation', {}, locale))} + ${resultName} + "\\n\\n${t('builder.sim.requestLabel', {}, locale)}" + ${requestName}`;
    const label = index === 0 ? t('builder.sim.label', {}, locale) : t('builder.sim.reviewLabel', {}, locale);
    return `${index === 0 ? 'let ' : ''}${resultName} = await agent(${prompt}, {\n`
      + `  label: ${JSON.stringify(`${label} · ${title}`)},\n`
      + `  dw: { executor: "${id}"${access} },\n});`;
  });
  const names = harnesses.map(({ title }) => title).join(', ');
  return {
    message: t('builder.sim.routedMessage', {
      names,
      readOnly: readOnly ? t('builder.sim.routedReadOnly', {}, locale) : '',
    }, locale),
    script: `export const meta = { name: ${JSON.stringify(t('builder.sim.metaName', {}, locale))}, description: ${JSON.stringify(t('builder.sim.metaDescription', {}, locale))} };\n`
      + `const ${requestName} = ${task};\n${steps.join('\n')}\nreturn ${resultName};\n`,
    questions: [],
  };
}
