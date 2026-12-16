import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { FakeExecutor } from '../src/executor/fake.js';
import { runWorkflow } from '../src/run.js';

const scriptPath = fileURLToPath(new URL('../workflows/runtime-improvement.workflow.js', import.meta.url));
const finding = {
  file: 'src/cli/studio/run.ts', line: 21, title: 'État du résultat',
  impact: 'Un résultat peut manquer dans le bilan.',
  check: 'Vérifier la transition entre deux résultats.',
};

describe('runtime improvement workflow', () => {
  it('runs the two audits and passes their evidence to an independent review', async () => {
    const executor = new FakeExecutor({
      respond(request) {
        if (request.label === 'Contre-revue') return { structured: {
          decision: 'observer', reason: 'La preuve reste insuffisante.', file: '', before: '', after: '', check: '',
        } };
        return { structured: { findings: request.label === 'Comportement' ? [finding] : [] } };
      },
    });
    const run = await runWorkflow({ scriptPath, executors: [executor], budget: 1000, args: { revision: 'test' } });
    expect(run.result).toMatchObject({ revision: 'test', recommendation: { decision: 'observer' } });
    expect(executor.calls.map((call) => call.request.label)).toEqual(['Comportement', 'Régressions', 'Contre-revue']);
    expect(executor.calls.at(-1)?.request.prompt).toContain(finding.title);
    expect(executor.calls.every(({ request }) => request.permissions.mode === 'read-only')).toBe(true);
  });

  it('avoids the review when the audits find nothing or the budget is exhausted', async () => {
    const empty = new FakeExecutor();
    const noFindings = await runWorkflow({ scriptPath, executors: [empty], budget: 1000 });
    expect(noFindings.result).toMatchObject({ recommendation: null });
    expect(empty.calls).toHaveLength(2);

    const exhausted = new FakeExecutor({ respond: () => ({ structured: { findings: [finding] }, usage: { output: 10 } }) });
    const limited = await runWorkflow({ scriptPath, executors: [exhausted], budget: 10, concurrency: 2 });
    expect(limited.result).toMatchObject({ recommendation: null });
    expect(exhausted.calls.every(({ request }) => request.label !== 'Contre-revue')).toBe(true);
  });
});
