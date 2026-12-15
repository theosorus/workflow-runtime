// Experiment: does resuming a COMPLETED run with the SAME script replay 100%
// of agent calls from the journal in @fish59fish/dynamic-workflows?
// Usage: node fish-resume-test.mjs <path-to-package-dir>
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const pkg = process.argv[2];
const { runWorkflow } = await import(pathToFileURL(join(pkg, "dist/workflow.js")).href);

function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

function fakeRunner(seed) {
  const rand = rng(seed);
  const live = [];
  return {
    live,
    async run(prompt) {
      live.push(prompt);
      await new Promise((r) => setTimeout(r, 5 + Math.floor(rand() * 40)));
      return `R(${prompt})`;
    },
  };
}

const SCRIPTS = {
  "parallel, 1 etape": `export const meta = { name: 'p1', description: 'x' }
const r = await parallel(['a','b','c','d','e','f'].map(x => () => agent('S1 ' + x)))
return r`,
  "pipeline, 2 etapes": `export const meta = { name: 'p2', description: 'x' }
return await pipeline(['a','b','c','d','e','f'],
  x => agent('S1 ' + x),
  (r, x) => agent('S2 ' + x + ' <- ' + r))`,
  "pipeline, 3 etapes": `export const meta = { name: 'p3', description: 'x' }
return await pipeline(['a','b','c','d','e','f'],
  x => agent('S1 ' + x),
  (r, x) => agent('S2 ' + x),
  (r, x) => agent('S3 ' + x))`,
};

async function once(script, seed, journal, runId) {
  const runner = fakeRunner(seed);
  const entries = new Map();
  await runWorkflow(script, {
    agent: runner,
    runId,
    cwd: mkdtempSync(join(tmpdir(), "q3-")),
    persistLogs: false,
    concurrency: 16,
    resumeJournal: journal,
    onAgentJournal: (e) => entries.set(`${e.runId}:${e.index}`, e),
  });
  return { live: runner.live, entries };
}

for (const [name, script] of Object.entries(SCRIPTS)) {
  const counts = [];
  for (let seed = 1; seed <= 20; seed++) {
    const runId = `run-${seed}`;
    const first = await once(script, seed, undefined, runId);
    // Resume: same script, same args, complete journal, different timings.
    const second = await once(script, seed + 1000, first.entries, runId);
    counts.push(second.live.length);
  }
  const total = (await once(script, 1, undefined, "t")).live.length;
  const avg = counts.reduce((a, b) => a + b, 0) / counts.length;
  console.log(`${name.padEnd(20)} agents=${total}  relances a la reprise (20 essais): min=${Math.min(...counts)} moy=${avg.toFixed(1)} max=${Math.max(...counts)}`);
}
