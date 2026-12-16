import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify, stripVTControlCharacters } from 'node:util';

const exec = promisify(execFile);
const workflow = 'workflows/runtime-improvement.workflow.js';
const scopes = {
  studio: ['src/cli/studio', 'tests/studio-'],
  journal: ['src/journal', 'src/run.ts', 'tests/journal', 'tests/runtime/run.test.ts'],
  harnais: ['src/executor', 'tests/executor'],
  boucle: ['scripts/improve-runtime.ts', workflow, 'tests/runtime-improvement.test.ts'],
} as const;
const defaultEvidence = {
  studio: ['src/cli/studio/run.ts', 'tests/studio-run.test.ts', 'src/cli/studio/form.ts'],
  journal: ['src/journal/scheduler.ts', 'tests/journal/resume.test.ts', 'src/run.ts'],
  harnais: ['src/executor/opencode.ts', 'tests/executor/opencode.test.ts', 'src/executor/authorization.ts'],
  boucle: [workflow, 'scripts/improve-runtime.ts', 'tests/runtime-improvement.test.ts'],
} as const;
const executors = ['fake', 'opencode', 'claude-code', 'codex'] as const;
type Focus = keyof typeof scopes;
type Executor = (typeof executors)[number];

interface Usage { input: number; output: number; costUsd?: number }
interface Finding { file: string; line: number; title: string; impact: string; check: string }
interface AnchoredFinding extends Finding { lane: string }
interface Excerpt { file: string; firstLine: number; lastLine: number; code: string }
interface Recommendation { decision: 'proposer' | 'observer'; reason: string; file: string; before: string; after: string; check: string }
interface WorkflowResult {
  version: 1;
  revision: string;
  focus: Focus;
  reviews: Array<{ lane: string; findings: Finding[] | null }>;
  recommendation: Recommendation | null;
}
interface FinalRecord {
  type: string;
  runId?: string;
  executionId?: string;
  status: string;
  exitCode: number;
  result?: WorkflowResult;
  usage?: Usage;
  agents?: Array<{ status: string }>;
  error?: { code?: string; message: string };
}
interface Check { label: string; code: number; durationMs: number }
interface RunSummary {
  runId?: string;
  executionId?: string;
  status: string;
  usage?: Usage;
  agents: number;
  cached: number;
  peak: number;
  durationMs: number;
  issues?: FinalRecord['error'];
}
interface Report {
  version: 1;
  revision: string;
  focus: Focus;
  executor: Executor;
  model?: string;
  startedAt: string;
  finishedAt?: string;
  status: 'running' | 'completed' | 'partial' | 'failed' | 'aborted';
  previousRevision?: string;
  checks: Check[];
  findings: AnchoredFinding[];
  rejectedFindings: number;
  run?: RunSummary;
  replay?: RunSummary & { matches: boolean };
  budgetStop?: { threshold: number; observed: number };
  candidate?: { status: 'prepared' | 'observe' | 'rejected'; explanation: string; file?: string; patch?: string; check?: string };
  snapshotUnchanged?: boolean;
  error?: string;
}

const usage = `Usage: npm run improve:runtime -- [--focus studio|journal|harnais|boucle]
  [--executor fake|opencode|claude-code|codex --model IDENTIFIANT]
  [--watch [--interval-ms NUMERO] [--cycles NUMERO]] [--replay]
  [--file CHEMIN [--line NUMERO]]
  [--budget JETONS] [--timeout-ms MS] [--output DOSSIER] [--rerun]

Le cycle audite le dernier commit, lance les contrôles et prépare un diff à relire.
Le mode watch attend une nouvelle révision. Le simulateur est le harnais par défaut.
`;

function parseOptions(argv: string[]) {
  const { values } = parseArgs({ args: argv, options: {
    focus: { type: 'string' }, executor: { type: 'string' }, model: { type: 'string' },
    budget: { type: 'string' }, output: { type: 'string' }, watch: { type: 'boolean' },
    cycles: { type: 'string' }, 'interval-ms': { type: 'string' }, replay: { type: 'boolean' },
    file: { type: 'string' }, line: { type: 'string' },
    'timeout-ms': { type: 'string' }, rerun: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  const focus = values.focus ?? 'studio';
  if (!Object.hasOwn(scopes, focus)) throw new Error(`Périmètre inconnu ${focus}`);
  const executor = values.executor ?? 'fake';
  if (!executors.includes(executor as Executor)) throw new Error(`Harnais inconnu ${executor}`);
  const model = values.model?.trim();
  if (executor === 'fake' ? values.model !== undefined : !model) {
    throw new Error('Choisis un modèle explicite avec un harnais réel. La simulation utilise ses propres réponses.');
  }
  if (!values.watch && (values.cycles !== undefined || values['interval-ms'] !== undefined)) {
    throw new Error('--cycles et --interval-ms nécessitent --watch.');
  }
  if (values.watch && values.rerun) throw new Error('--rerun est réservé à une relance ponctuelle.');
  if (values.line !== undefined && !values.file) throw new Error('--line nécessite --file.');
  const root = fileURLToPath(new URL('../', import.meta.url));
  return {
    root, focus: focus as Focus, executor: executor as Executor, model,
    file: values.file, line: positiveInteger(values.line, 1, '--line'),
    output: resolve(root, values.output ?? '.dw/improvement'),
    budget: positiveInteger(values.budget, 8000, '--budget'),
    timeout: positiveInteger(values['timeout-ms'], 240_000, '--timeout-ms', 2_147_453_647),
    interval: positiveInteger(values['interval-ms'], 60_000, '--interval-ms', 2_147_483_647),
    cycles: values.watch ? positiveInteger(values.cycles, Infinity, '--cycles') : 1,
    watch: values.watch === true, replay: values.replay === true,
    rerun: values.rerun === true, help: values.help === true,
  };
}
type Options = ReturnType<typeof parseOptions>;

function positiveInteger(input: string | undefined, fallback: number, option: string, max = Number.MAX_SAFE_INTEGER): number {
  if (input === undefined) return fallback;
  const value = Number(input);
  if (!/^\d+$/.test(input) || !Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new Error(`${option} doit être un entier entre 1 et ${max}.`);
  }
  return value;
}

function message(value: unknown): string {
  return stripVTControlCharacters(value instanceof Error ? value.message : String(value)).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');
}

function log(text: string): void {
  process.stderr.write(`[${new Date().toISOString().slice(11, 19)}] ${message(text)}\n`);
}

async function command(
  label: string, file: string, argv: string[], cwd: string, artifacts: string,
  signal: AbortSignal, timeoutMs: number, observe?: (line: string) => void,
): Promise<Check> {
  signal.throwIfAborted();
  const start = performance.now();
  const child = spawn(file, argv, { cwd, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
  let timeout = false;
  let killTimer: NodeJS.Timeout | undefined;
  let failure: unknown;
  const kill = (hard: boolean) => {
    const stopSignal = hard ? 'SIGKILL' : 'SIGTERM';
    try {
      if (hard && process.platform !== 'win32' && child.pid !== undefined) process.kill(-child.pid, stopSignal);
      else child.kill(stopSignal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') failure ??= error;
    }
  };
  const stop = () => {
    if (killTimer) return;
    kill(false);
    killTimer = setTimeout(() => kill(true), 15_000).unref();
  };
  const timer = setTimeout(() => { timeout = true; stop(); }, timeoutMs).unref();
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  const output = pipeline(child.stdout, createWriteStream(join(artifacts, `${label}.log`), { mode: 0o600 }))
    .catch((error: unknown) => { failure ??= error; stop(); });
  const diagnostics = pipeline(child.stderr, createWriteStream(join(artifacts, `${label}.stderr.log`), { mode: 0o600 }))
    .catch((error: unknown) => { failure ??= error; stop(); });
  const lines = observe ? createInterface({ input: child.stdout, crlfDelay: Infinity }) : undefined;
  lines?.on('error', (error: unknown) => { failure ??= error; stop(); });
  lines?.on('line', (line) => {
    try { observe?.(line); } catch (error) { failure ??= error; stop(); }
  });
  const closed = new Promise<number>((done) => {
    child.once('error', (error) => { failure ??= error; });
    child.once('close', (code) => done(code ?? 1));
  });
  try {
    const [code] = await Promise.all([closed, output, diagnostics]);
    if (failure) throw failure;
    if (timeout) log(`${label} a dépassé son délai.`);
    return { label, code: timeout ? 124 : code, durationMs: Math.round(performance.now() - start) };
  } finally {
    clearTimeout(timer);
    clearTimeout(killTimer);
    signal.removeEventListener('abort', stop);
    lines?.close();
  }
}

async function git(root: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec('git', ['-C', root, ...args], { timeout: 15_000, maxBuffer: 16 * 1024 * 1024 });
  return stdout;
}

async function readReport(path: string): Promise<Report | undefined> {
  try {
    const report = JSON.parse(await readFile(path, 'utf8')) as Report | null;
    return report?.version === 1 ? report : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    return undefined;
  }
}

async function previousReport(root: string, state: string, revision: string): Promise<Report | undefined> {
  const ancestors = (await git(root, 'log', '-n', '15', '--format=%H', revision)).trim().split('\n').slice(1);
  for (const ancestor of ancestors) {
    const value = await readReport(join(state, ancestor, 'report.json'));
    if (value?.revision === ancestor
      && (value.status === 'completed' || (value.status === 'partial' && value.findings.length > 0))) return value;
  }
  return undefined;
}

interface SourceScope {
  root: string;
  allowed: readonly string[];
  tracked: ReadonlySet<string>;
}

async function localSource(scope: SourceScope, file: string): Promise<string | undefined> {
  if (!/^[\w./-]+$/.test(file) || !scope.tracked.has(file) ||
    !scope.allowed.some((allowed) => file === allowed || file.startsWith(allowed.endsWith('-') ? allowed : allowed + '/'))) return undefined;
  try {
    const path = join(scope.root, file);
    if (!(await lstat(path)).isFile() || !(await realpath(path)).startsWith(scope.root + sep)) return undefined;
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function fingerprint(root: string, tracked: readonly string[]): Promise<string> {
  const hash = createHash('sha256');
  for (const file of tracked) {
    const path = join(root, file);
    hash.update(file).update('\0');
    try {
      const info = await lstat(path);
      if (info.isFile() && (await realpath(path)).startsWith(root + sep)) {
        const data = await readFile(path);
        hash.update(String(data.length)).update(':').update(data);
      } else {
        hash.update('non-regular');
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      hash.update('missing');
    }
  }
  return hash.digest('hex');
}

async function anchorFindings(scope: SourceScope, reviews: WorkflowResult['reviews'], report: Report): Promise<void> {
  const seen = new Set<string>();
  for (const review of reviews) {
    for (const finding of review.findings ?? []) {
      const source = await localSource(scope, finding.file);
      if (source === undefined || !Number.isSafeInteger(finding.line) || finding.line < 1 || finding.line > source.split('\n').length) {
        report.rejectedFindings++;
        continue;
      }
      const key = `${finding.file}:${finding.line}:${finding.title.toLowerCase().trim()}`;
      if (!seen.has(key)) report.findings.push({ ...finding, lane: review.lane });
      seen.add(key);
    }
  }
}

async function recoverReviews(snapshot: string, artifacts: string, runId: string, signal: AbortSignal): Promise<WorkflowResult['reviews']> {
  const inspected = await command('inspect', process.execPath, [
    'dist/cli.js', 'inspect', runId, '--journal-dir', join(artifacts, 'runs'), '--results', '--json',
  ], snapshot, artifacts, signal, 15_000);
  if (inspected.code !== 0) return [];
  const journal = JSON.parse(await readFile(join(artifacts, 'inspect.log'), 'utf8')) as {
    replayEntries: Array<{ status: string; label: string; value?: { findings?: Finding[] } }>;
  };
  return journal.replayEntries.flatMap(({ status, label, value }) =>
    status === 'ok' && (label === 'Comportement' || label === 'Régressions') && Array.isArray(value?.findings)
      ? [{ lane: label, findings: value.findings }] : []);
}

async function collectEvidence(scope: SourceScope, candidates: readonly string[], file?: string, line = 1): Promise<Excerpt[]> {
  if (file !== undefined) {
    const source = await localSource(scope, file);
    if (source === undefined || !/\.(?:ts|js)$/.test(file)) throw new Error(`Fichier hors du périmètre suivi ${file}.`);
    const lines = source.split('\n');
    if (line > lines.length) throw new Error(`Ligne ${line} absente du fichier ${file}.`);
    const first = Math.max(0, line - 20);
    const selected = lines.slice(first, line + 20);
    const code = selected.join('\n');
    if (code.length > 6500) throw new Error('La fenêtre ciblée dépasse 6 500 caractères.');
    return [{ file, firstLine: first + 1, lastLine: first + selected.length, code }];
  }
  const excerpts: Excerpt[] = [];
  let remaining = 12_000;
  for (const file of new Set(candidates)) {
    if (remaining < 300 || excerpts.length >= 4) break;
    const source = await localSource(scope, file);
    if (source === undefined || !/\.(?:ts|js)$/.test(file)) continue;
    const lines = source.slice(0, Math.min(6500, remaining)).split('\n');
    if (source.length > Math.min(6500, remaining)) lines.pop();
    const code = lines.join('\n');
    if (code === '') continue;
    excerpts.push({ file, firstLine: 1, lastLine: lines.length, code });
    remaining -= code.length;
  }
  return excerpts;
}

async function preparePatch(scope: SourceScope, suggestion: Recommendation, scratch: string, reportDir: string): Promise<NonNullable<Report['candidate']>> {
  const { file, before, after, reason, check } = suggestion;
  if (suggestion.decision !== 'proposer') return { status: 'observe', explanation: reason };
  const rejected = (explanation: string) => ({ status: 'rejected' as const, explanation, file });
  const source = await localSource(scope, file);
  if (source === undefined || !/\.(?:ts|js)$/.test(file) || before.length < 12 || before === after) {
    return rejected('Le changement doit viser un extrait utile d’un fichier source suivi dans le périmètre.');
  }
  const start = source.indexOf(before);
  if (start < 0 || source.indexOf(before, start + 1) >= 0) return rejected('L’extrait à remplacer est absent ou ambigu.');

  const original = join(scratch, 'original', file);
  const edited = join(scratch, 'edited', file);
  await mkdir(dirname(original), { recursive: true });
  await mkdir(dirname(edited), { recursive: true });
  await writeFile(original, source);
  await writeFile(edited, source.slice(0, start) + after + source.slice(start + before.length));
  const { stdout } = await exec('git', ['diff', '--no-index', '--no-ext-diff', '--no-color', '--', `original/${file}`, `edited/${file}`], { cwd: scratch })
    .catch((error: { code: number; stdout: string }) => {
      if (error.code !== 1) throw error;
      return { stdout: error.stdout };
    });
  const patch = stdout.replace(/^diff --git a\/original\/(.+) b\/edited\/(.+)$/m, 'diff --git a/$1 b/$2')
    .replace(/^--- a\/original\//m, '--- a/').replace(/^\+\+\+ b\/edited\//m, '+++ b/');
  const candidate = join(scratch, 'candidate.patch');
  await writeFile(candidate, patch, { mode: 0o600, flag: 'wx' });
  try {
    await exec('git', ['apply', '--check', candidate], { cwd: scope.root, timeout: 15_000 });
  } catch (error) {
    return rejected(`Le contrôle d’application a échoué. ${message(error)}`);
  }
  await writeFile(join(reportDir, 'candidate.patch'), patch, { mode: 0o600, flag: 'wx' });
  return { status: 'prepared', explanation: reason, file, patch: 'candidate.patch', check };
}

function observeRun(onUsage: (output: number) => void) {
  let final: FinalRecord | undefined;
  let lastEvent = Date.now();
  let peak = 0;
  const active = new Map<string, string>();
  const usage = new Map<string, number>();
  let spent = 0;
  return {
    line(line: string) {
      const event = JSON.parse(line) as {
        type: string; title?: string; call?: { callId: string; label: string }; runId?: string; usage?: Usage;
      };
      lastEvent = Date.now();
      if (event.type === 'run.start') log(`run ${event.runId}`);
      if (event.type === 'phase') log(event.title ?? 'Phase');
      if (event.type === 'agent.start' && event.call) {
        active.set(event.call.callId, event.call.label);
        peak = Math.max(peak, active.size);
        log(`  → ${event.call.label}`);
      }
      if ((event.type === 'agent.end' || event.type === 'agent.error') && event.call) {
        active.delete(event.call.callId);
        log(`  ${event.type === 'agent.end' ? '✓' : '×'} ${event.call.label}`);
      }
      if (event.call && event.usage) {
        spent += event.usage.output - (usage.get(event.call.callId) ?? 0);
        usage.set(event.call.callId, event.usage.output);
        if (active.size) onUsage(spent);
      }
      if (event.type === 'agent.cached') log(`  ↺ ${event.call?.label}`);
      if (event.type === 'run.result') final = event as FinalRecord;
    },
    heartbeat() {
      if (final) return;
      log(`En cours · ${active.size} agent(s) actif(s) · ${spent} jetons de sortie observés · dernier événement il y a ${Math.floor((Date.now() - lastEvent) / 1000)} s`);
    },
    finish() { return { final, peak }; },
  };
}

function summarize(value: FinalRecord, peak: number, durationMs: number): RunSummary {
  const agents = value.agents ?? [];
  return {
    status: value.status, agents: agents.length, cached: agents.filter(({ status }) => status === 'cached').length, peak, durationMs,
    ...(value.runId === undefined ? {} : { runId: value.runId }),
    ...(value.executionId === undefined ? {} : { executionId: value.executionId }),
    ...(value.usage === undefined ? {} : { usage: value.usage }),
    ...(value.error === undefined ? {} : { issues: value.error }),
  };
}

async function cycle(options: Options, revision: string, artifacts: string, state: string, signal: AbortSignal): Promise<Report> {
  const report: Report = {
    version: 1, revision, focus: options.focus, executor: options.executor,
    ...(options.model === undefined ? {} : { model: options.model }),
    startedAt: new Date().toISOString(), status: 'running', checks: [], findings: [], rejectedFindings: 0,
  };
  const scratch = await mkdtemp(join(tmpdir(), 'dw-improvement-'));
  const snapshot = await realpath(scratch).then((dir) => join(dir, 'snapshot'));
  try {
    await writeFile(join(artifacts, 'report.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
    await mkdir(snapshot);
    const archive = join(scratch, 'snapshot.tar');
    await git(options.root, 'archive', '--format=tar', `--output=${archive}`, revision);
    await exec('tar', ['-xf', archive, '-C', snapshot], { timeout: 30_000, signal });
    const tracked = (await git(options.root, 'ls-tree', '-r', '--name-only', '-z', revision)).split('\0').filter(Boolean);
    const start = await fingerprint(snapshot, tracked);
    const checked = async (label: string, file: string, argv: string[], timeoutMs: number) => {
      const check = await command(label, file, argv, snapshot, artifacts, signal, timeoutMs);
      report.checks.push(check);
      log(`${label} · code ${check.code} · ${check.durationMs} ms`);
      signal.throwIfAborted();
      return check.code;
    };
    if (await checked('install', 'npm', ['ci', '--ignore-scripts', '--prefer-offline', '--no-audit', '--no-fund'], 180_000) !== 0) throw new Error('Installation échouée.');
    await checked('typecheck', 'npm', ['run', 'typecheck'], 120_000);
    await checked('tests', 'npm', ['test'], 240_000);
    if (await checked('build', 'npm', ['run', 'build'], 120_000) !== 0) throw new Error('Compilation échouée.');
    const previous = await previousReport(options.root, state, revision);
    if (previous) report.previousRevision = previous.revision;
    const inputs = join(artifacts, 'input.json');
    const allowed = scopes[options.focus];
    const sourceScope = { root: snapshot, tracked: new Set(tracked), allowed };
    const changed = (await git(options.root, 'diff-tree', '--no-commit-id', '--name-only', '-r', '-z', revision)).split('\0').filter(Boolean);
    const prior = previous?.findings.slice(0, 4) ?? [];
    const excerpts = await collectEvidence(sourceScope, [...changed, ...prior.map(({ file }) => file), ...defaultEvidence[options.focus]],
      options.file, options.line);
    if (!excerpts.length) throw new Error('Aucun extrait de code disponible dans ce périmètre.');
    const reviewDir = join(dirname(snapshot), 'review');
    const reviewPaths = excerpts.map(({ file }) => file);
    for (const { file, firstLine, code } of excerpts) {
      const path = join(reviewDir, file);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, '\n'.repeat(firstLine - 1) + code + '\n');
    }
    const reviewStart = await fingerprint(reviewDir, reviewPaths);
    const unchanged = async () => start === await fingerprint(snapshot, tracked) && reviewStart === await fingerprint(reviewDir, reviewPaths);
    const checks = report.checks.map(({ label, code }) => ({ label, code }));
    await writeFile(inputs, JSON.stringify({ focus: options.focus, revision, paths: reviewPaths, checks, previous: prior, excerpts }, null, 2) + '\n', { mode: 0o600 });
    log(`Extraits soumis · ${excerpts.map(({ file, firstLine, lastLine }) => `${file}:${firstLine}–${lastLine}`).join(' · ')}`);
    const base = ['dist/cli.js', 'run', workflow, '--executor', options.executor, '--args', `@${inputs}`, '--cwd', reviewDir,
      '--journal-dir', join(artifacts, 'runs'), '--budget', String(options.budget), '--concurrency', '2',
      '--timeout-ms', String(options.timeout), '--events', '--fail-on-agent-error'];
    if (options.model) base.push('--model', options.model);
    const run = async (label: string, args: string[]) => {
      const cutoff = new AbortController();
      const observer = observeRun((observed) => {
        if (observed < options.budget || cutoff.signal.aborted || signal.aborted) return;
        report.budgetStop = { threshold: options.budget, observed };
        log(`Seuil observé · ${observed} / ${options.budget} jetons · demande d’arrêt`);
        cutoff.abort();
      });
      const heartbeat = setInterval(observer.heartbeat, 20_000).unref();
      try {
        const execution = await command(label, process.execPath, args, snapshot, artifacts, AbortSignal.any([signal, cutoff.signal]),
          options.timeout + 30_000, observer.line);
        return { ...observer.finish(), execution };
      } finally {
        clearInterval(heartbeat);
      }
    };
    const first = await run('workflow', base);
    if (first.final) report.run = summarize(first.final, first.peak, first.execution.durationMs);
    signal.throwIfAborted();
    if (!first.final) throw new Error('Le flux du workflow ne contient aucun résultat terminal.');
    log(`activité maximale ${first.peak} agent(s) · ${first.final.usage?.output ?? 'inconnus'} jetons de sortie`);
    report.snapshotUnchanged = await unchanged();
    if (!report.snapshotUnchanged) throw new Error('Les fichiers suivis ont changé dans la copie d’audit.');
    const result = first.final.result;
    if (result?.version !== 1 || result.revision !== revision || result.focus !== options.focus) {
      report.error = report.budgetStop ? 'Arrêt demandé après franchissement du seuil observé.'
        : first.final.error?.message ?? 'Le rapport du workflow est absent ou incompatible.';
      const reviews = first.final.runId ? await recoverReviews(snapshot, artifacts, first.final.runId, signal) : [];
      signal.throwIfAborted();
      await anchorFindings({ ...sourceScope, allowed: reviewPaths }, reviews, report);
      report.status = reviews.length ? 'partial' : 'failed';
      return report;
    }
    const evidenceScope = { ...sourceScope, allowed: reviewPaths };
    await anchorFindings(evidenceScope, result.reviews, report);
    if (result.recommendation) report.candidate = await preparePatch(evidenceScope, result.recommendation, scratch, artifacts);
    const agents = first.final.agents ?? [];
    const succeeded = first.execution.code === 0 && first.final.status === 'completed' && first.final.exitCode === 0
      && !report.budgetStop && agents.length >= 2 && agents.every((agent) => agent.status === 'ok');
    if (options.replay && succeeded && first.final.runId) {
      const replay = await run('replay', [...base, '--resume', first.final.runId]);
      if (!replay.final) {
        signal.throwIfAborted();
        throw new Error('La reprise ne contient aucun résultat terminal.');
      }
      const { final } = replay;
      const matches = replay.execution.code === 0 && final.status === 'completed' && final.exitCode === 0
        && final.runId === first.final.runId && final.executionId !== first.final.executionId
        && final.usage?.input === 0 && final.usage.output === 0 && (final.agents ?? []).length === agents.length
        && (final.agents ?? []).every((agent) => agent.status === 'cached')
        && JSON.stringify(final.result) === JSON.stringify(result);
      report.replay = { ...summarize(final, replay.peak, replay.execution.durationMs), matches };
      signal.throwIfAborted();
      report.snapshotUnchanged = await unchanged();
      if (!report.snapshotUnchanged) throw new Error('Les fichiers suivis ont changé à la reprise.');
      log(matches ? 'reprise identique · zéro jeton' : 'écart constaté à la reprise');
    }
    report.status = succeeded && report.checks.every((check) => check.code === 0) && (report.replay?.matches ?? true) ? 'completed' : 'partial';
  } catch (error) {
    report.error = message(error);
    report.status = signal.aborted ? 'aborted' : 'failed';
  } finally {
    try {
      report.finishedAt = new Date().toISOString();
      await writeFile(join(artifacts, 'report.json.tmp'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
      await rename(join(artifacts, 'report.json.tmp'), join(artifacts, 'report.json'));
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }
  return report;
}

async function main(options: Options, signal: AbortSignal): Promise<number> {
  if (options.help) {
    process.stdout.write(usage);
    return 0;
  }
  const key = createHash('sha256').update(JSON.stringify([options.model, options.budget, options.timeout, options.file, options.line])).digest('hex').slice(0, 12);
  const state = join(options.output, `${options.focus}-${options.executor}-${key}`);
  await mkdir(state, { recursive: true, mode: 0o700 });
  let completed = 0;
  let lastCode = 0;
  let lastSeen: string | undefined;
  while (!signal.aborted && completed < options.cycles) {
    const revision = (await git(options.root, 'rev-parse', '--verify', 'HEAD')).trim();
    if (revision !== lastSeen) {
      lastSeen = revision;
      const path = join(state, revision);
      let artifacts: string | undefined;
      try {
        if (options.rerun) artifacts = await mkdtemp(join(state, `${revision}-rerun-`));
        else {
          await mkdir(path, { mode: 0o700 });
          artifacts = path;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        log(`Révision ${revision.slice(0, 12)} déjà prise en charge · ${path}`);
        if (!options.watch) {
          const reportPath = join(path, 'report.json');
          const existing = await readReport(reportPath);
          process.stdout.write(JSON.stringify({
            status: existing?.status ?? 'claimed', revision, path: reportPath, runId: existing?.run?.runId, reused: true,
          }) + '\n');
          return existing?.status === 'completed' ? 0 : 1;
        }
      }
      if (artifacts) {
        log(`Audit ${options.focus} · ${revision.slice(0, 12)} · ${options.executor}${options.model ? ' / ' + options.model : ''}`);
        const result = await cycle(options, revision, artifacts, state, signal);
        completed++;
        lastCode = result.status === 'completed' ? 0 : 1;
        log(`${result.status} · ${result.findings.length} constat(s) ancré(s) · ${result.error ?? join(artifacts, 'report.json')}`);
        process.stdout.write(JSON.stringify({ status: result.status, revision, path: join(artifacts, 'report.json'), runId: result.run?.runId }) + '\n');
      }
    }
    if (!options.watch || completed >= options.cycles) break;
    await delay(options.interval, undefined, { signal }).catch((error: unknown) => {
      if (!signal.aborted) throw error;
    });
  }
  return lastCode;
}

const controller = new AbortController();
const interrupt = () => controller.abort(130);
const terminate = () => controller.abort(143);
process.once('SIGINT', interrupt);
process.once('SIGTERM', terminate);
try {
  const code = await main(parseOptions(process.argv.slice(2)), controller.signal);
  process.exitCode = controller.signal.aborted ? Number(controller.signal.reason) : code;
} catch (error) {
  log(message(error));
  process.exitCode = controller.signal.aborted ? Number(controller.signal.reason) : 1;
} finally {
  process.removeListener('SIGINT', interrupt);
  process.removeListener('SIGTERM', terminate);
}
