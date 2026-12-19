/**
 * Builder evaluation: sends each case of scripts/builder-evals.json to a real
 * Builder through `dw builder` (the public interface), keeps every answer and
 * checks the shape of the proposed workflows. It spends tokens: it is not a
 * test. Read the saved scripts too, the checks only see the shape.
 *
 *   npm run build
 *   node scripts/eval-builder.ts --executor opencode --model openrouter/mistralai/mistral-5-flash \
 *     --out /tmp/builder-eval/baseline [--cases audit-routes,i18n-large] [--concurrency 4] [--workspace DIR]
 */

import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

interface Check { pattern: string; why: string; target?: 'script' | 'message' | 'both' }
interface EvalCase {
  id: string;
  request: string;
  size: string;
  expect: string;
  checks: Check[];
  project?: 'workspace';
  script?: string;
  maxAgents?: number;
}
interface Reply { message?: string; script?: string; questions?: unknown[]; issues?: unknown[]; error?: unknown; usage?: { input: number; output: number } }

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { values } = parseArgs({
  options: {
    executor: { type: 'string', default: 'opencode' },
    model: { type: 'string' },
    out: { type: 'string' },
    cases: { type: 'string' },
    concurrency: { type: 'string', default: '4' },
    workspace: { type: 'string', default: resolve(root, '..') },
    timeout: { type: 'string', default: '600000' },
  },
});
if (!values.out) throw new Error('--out <dossier> est obligatoire');
const out = resolve(values.out);
const all = (JSON.parse(await readFile(join(root, 'scripts/builder-evals.json'), 'utf8')) as { cases: EvalCase[] }).cases;
const wanted = values.cases?.split(',').map((id) => id.trim()).filter(Boolean);
const cases = wanted ? all.filter((c) => wanted.includes(c.id)) : all;
await mkdir(out, { recursive: true });

function run(file: string, args: string[], timeoutMs: number): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((done) => {
    execFile(file, args, { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' }, (error, stdout, stderr) => {
      done({ stdout: String(stdout), stderr: String(stderr), code: error ? (typeof error.code === 'number' ? error.code : null) : 0 });
    });
  });
}

function regex(pattern: string): RegExp {
  // (?i) prefix as in the shared eval format.
  return pattern.startsWith('(?i)') ? new RegExp(pattern.slice(4), 'iu') : new RegExp(pattern, 'u');
}

function metrics(script: string) {
  const count = (re: RegExp) => (script.match(re) ?? []).length;
  return {
    agentCalls: count(/\bagent\(/g),
    schemas: count(/\bschema\s*:/g),
    pipelines: count(/\bpipeline\(/g),
    parallels: count(/\bparallel\(/g),
    loops: count(/\b(while|for)\s*\(/g),
    readOnly: count(/read-only/g),
    worktrees: count(/isolation\s*:\s*['"]worktree['"]/g),
    filterBoolean: count(/filter\(Boolean\)/g),
    // Agents inside helper functions do not appear in the studio graph's flow.
    helpers: count(/\bfunction\s+\w+\s*\(|\bconst\s+\w+\s*=\s*(async\s*)?\([^)]*\)\s*=>/g),
    lines: script.split('\n').length,
  };
}

async function evaluate(c: EvalCase) {
  const dir = join(out, c.id);
  await mkdir(dir, { recursive: true });
  const request = {
    messages: [{ role: 'user', content: c.request }],
    size: c.size,
    clarify: false,
    ...(c.script === undefined ? {} : { script: c.script }),
    harnesses: [{ id: values.executor }],
  };
  await writeFile(join(dir, 'request.json'), JSON.stringify(request, null, 2));
  const args = [join(root, 'dist/cli.js'), 'builder', '--request', `@${join(dir, 'request.json')}`, '--executor', values.executor!,
    '--format', 'ndjson', ...(values.model ? ['--model', values.model] : []),
    ...(c.project === 'workspace' ? ['--cwd', values.workspace!] : [])];
  const started = Date.now();
  const result = await run(process.execPath, args, Number(values.timeout));
  const seconds = Math.round((Date.now() - started) / 1000);
  const lines = result.stdout.split('\n').filter((line) => line.trim().startsWith('{'));
  const final = lines.map((line) => JSON.parse(line) as Reply & { type?: string }).filter((event) => event.type === 'builder.result').at(-1);
  const reply: Reply = final ?? { error: result.stderr.trim() || 'pas de résultat' };
  await writeFile(join(dir, 'reply.json'), JSON.stringify(reply, null, 2));
  const script = reply.script ?? '';
  if (script) await writeFile(join(dir, 'script.js'), script);
  const message = reply.message ?? '';
  const failed: string[] = [];
  for (const check of c.checks) {
    const target = check.target ?? 'script';
    const text = target === 'script' ? script : target === 'message' ? message : `${message}\n${script}`;
    if (!regex(check.pattern).test(text)) failed.push(check.why);
  }
  const m = metrics(script);
  if (c.maxAgents !== undefined && m.agentCalls > c.maxAgents) failed.push(`au plus ${c.maxAgents} agents (${m.agentCalls})`);
  if (!final) failed.push('aucune réponse');
  const passed = c.checks.length + (c.maxAgents === undefined ? 0 : 1) - failed.length;
  return { id: c.id, seconds, passed, total: c.checks.length + (c.maxAgents === undefined ? 0 : 1), failed, metrics: m,
    issues: (reply.issues ?? []).length, usage: reply.usage, error: reply.error === undefined ? undefined : String(JSON.stringify(reply.error)).slice(0, 300) };
}

const results: Awaited<ReturnType<typeof evaluate>>[] = [];
const queue = [...cases];
await Promise.all(Array.from({ length: Math.max(1, Number(values.concurrency)) }, async () => {
  for (let next = queue.shift(); next; next = queue.shift()) {
    const r = await evaluate(next);
    results.push(r);
    console.log(`${r.failed.length === 0 ? 'OK  ' : 'FAIL'} ${r.id.padEnd(22)} ${r.passed}/${r.total}  ${String(r.seconds).padStart(4)} s  agents ${r.metrics.agentCalls}`
      + `  schemas ${r.metrics.schemas}  pipeline ${r.metrics.pipelines}  parallel ${r.metrics.parallels}  fonctions ${r.metrics.helpers}${r.failed.length ? `  manque : ${r.failed.join(' ; ')}` : ''}${r.error ? `  erreur : ${r.error}` : ''}`);
  }
}));
results.sort((a, b) => a.id.localeCompare(b.id));
const passed = results.reduce((n, r) => n + r.passed, 0);
const total = results.reduce((n, r) => n + r.total, 0);
await writeFile(join(out, 'summary.json'), JSON.stringify({ executor: values.executor, model: values.model, passed, total, results }, null, 2));
console.log(`Total ${passed}/${total} contrôles, ${results.filter((r) => r.failed.length === 0).length}/${results.length} cas complets. Détails : ${out}`);
