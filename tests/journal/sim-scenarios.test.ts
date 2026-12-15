import { writeFileSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { withTempDir } from '../helpers.js';
import { SHAPES, runScenario, seeds, type Scenario, type ScenarioOutcome, type ShapeName } from './sim.js';

// The simulation uses 30 timings per case; at least 20 are required here.
const TIMINGS = seeds(24);

const report: string[] = [];
afterAll(() => {
  // Average reruns and exposed reuses per case, as printed by journal-sim.mjs:
  // DW_SIM_REPORT=/path/to/report.txt npx vitest run tests/journal/sim-scenarios.test.ts
  const target = process.env['DW_SIM_REPORT'];
  if (target) writeFileSync(target, `${report.join('\n')}\n`);
});

async function scenario(name: string, spec: Scenario): Promise<ScenarioOutcome[]> {
  const outcomes = await withTempDir((dir) => Promise.all(TIMINGS.map((seed) => runScenario(dir, spec, seed))));
  const avg = outcomes.reduce((sum, o) => sum + o.live, 0) / outcomes.length;
  const exposed = outcomes.reduce((sum, o) => sum + o.exposed, 0);
  report.push(`${name.padEnd(34)} ${String(outcomes[0]?.total).padStart(2)} agents | ${avg.toFixed(1).padStart(4)} relances, ${String(exposed).padStart(3)} exposees`);
  for (const o of outcomes) {
    // Same results as a fresh run of the edited script: reuse never changes what the script computes.
    expect(o.resumed.result, `seed ${o.seed}`).toEqual(o.reference);
    // The simulation's safety oracle.
    expect(o.exposed, `seed ${o.seed}: exposed reuse`).toBe(0);
    expect(o.live).toBeLessThanOrEqual(o.resumed.agents.length);
  }
  return outcomes;
}

const lives = (outcomes: ScenarioOutcome[]) => outcomes.map((o) => o.live);

describe('D15 on the simulation scenarios (FakeExecutor, 24 timings each)', () => {
  describe('identical resume of a finished run: nothing runs again', () => {
    for (const shape of Object.keys(SHAPES) as ShapeName[]) {
      it(shape, async () => {
        const outcomes = await scenario(`identique: ${shape}`, { shape });
        expect(lives(outcomes)).toEqual(outcomes.map(() => 0));
        for (const o of outcomes) expect(o.resumed.agents.every((a) => a.status === 'cached')).toBe(true);
      });
    }
  });

  describe('a reader is modified', () => {
    it('pipeline 2 etapes (audit c)', async () => {
      const outcomes = await scenario('lecteur: pipeline 2 etapes', { shape: 'pipeline 2 etapes', edit: 'editReader' });
      // At least the edited reader and the writer fed by it.
      for (const o of outcomes) expect(o.live).toBeGreaterThanOrEqual(2);
    });
    it('pipeline 3 etapes (audit c)', async () => {
      const outcomes = await scenario('lecteur: pipeline 3 etapes', { shape: 'pipeline 3 etapes', edit: 'editReader' });
      for (const o of outcomes) expect(o.live).toBeGreaterThanOrEqual(3);
    });
    it('concurrence a la main (audit c)', async () => {
      await scenario('lecteur: concurrence a la main', { shape: 'concurrence a la main', edit: 'editReader' });
    });
    it('sequence (review part 1): only the reader and its consumer run again', async () => {
      const outcomes = await scenario('lecteur: sequence (review part 1)', { shape: 'sequence lecteurs/ecrivains', edit: 'reviewPart1' });
      expect(lives(outcomes)).toEqual(outcomes.map(() => 2));
    });
  });

  describe('a writer is modified', () => {
    it('pipeline 2 etapes (fix c)', async () => {
      await scenario('ecrivain: pipeline 2 etapes', { shape: 'pipeline 2 etapes', edit: 'editFixC' });
    });
    it('pipeline 3 etapes (fix c)', async () => {
      await scenario('ecrivain: pipeline 3 etapes', { shape: 'pipeline 3 etapes', edit: 'editFixC' });
    });
    it('concurrence a la main (fix c)', async () => {
      await scenario('ecrivain: concurrence a la main', { shape: 'concurrence a la main', edit: 'editFixC' });
    });
    it('sequence (migrate part 1): everything after it runs again', async () => {
      const outcomes = await scenario('ecrivain: sequence (migrate part 1)', { shape: 'sequence lecteurs/ecrivains', edit: 'migratePart1' });
      expect(lives(outcomes)).toEqual(outcomes.map(() => 4));
    });
  });

  describe('an agent is added or removed', () => {
    it('a writer is added: it and everything after it run', async () => {
      const outcomes = await scenario('ajout d un ecrivain', { shape: 'sequence lecteurs/ecrivains', extra: 'writer' });
      expect(lives(outcomes)).toEqual(outcomes.map(() => 4));
    });
    it('a reader is added: only it runs', async () => {
      const outcomes = await scenario('ajout d un lecteur', { shape: 'sequence lecteurs/ecrivains', extra: 'reader' });
      expect(lives(outcomes)).toEqual(outcomes.map(() => 1));
    });
    it('a writer is removed: everything after it runs again', async () => {
      const outcomes = await scenario('retrait d un ecrivain', { shape: 'sequence lecteurs/ecrivains', edit: 'removeMigratePart1' });
      expect(lives(outcomes)).toEqual(outcomes.map(() => 3));
    });
  });

  describe('with 2 concurrent agents (start order differs from issue order)', () => {
    for (const shape of ['pipeline 3 etapes', 'parallel de pipelines', 'concurrence a la main'] as const) {
      it(`identical resume: ${shape}`, async () => {
        const outcomes = await scenario(`identique, concurrence 2: ${shape}`, { shape, concurrency: 2 });
        expect(lives(outcomes)).toEqual(outcomes.map(() => 0));
      });
    }
    it('reader modified: pipeline 3 etapes', async () => {
      await scenario('lecteur, concurrence 2: pipeline 3 etapes', { shape: 'pipeline 3 etapes', edit: 'editReader', concurrency: 2 });
    });
    it('writer modified: pipeline 3 etapes', async () => {
      await scenario('ecrivain, concurrence 2: pipeline 3 etapes', { shape: 'pipeline 3 etapes', edit: 'editFixC', concurrency: 2 });
    });
    it('writer modified: concurrence a la main', async () => {
      await scenario('ecrivain, concurrence 2: concurrence main', { shape: 'concurrence a la main', edit: 'editFixC', concurrency: 2 });
    });
  });
});
