import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';
import { META, script, withTempDir } from './helpers.js';

async function cli(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const code = await main(argv, { stdout: (t) => (stdout += t), stderr: (t) => (stderr += t) });
  return { code, stdout, stderr };
}

function records(stdout: string): Record<string, unknown>[] {
  return stdout.trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe('dw graph', () => {
  it('keeps the deferred branch of a mapped parallel call inside the fork exactly once', async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, 'mapped.js');
      await writeFile(file, script([
        'const input = [];',
        'await parallel((await agent("Liste")).map(({ label }) => () => agent(label, { label })));',
        'await parallel(input.map(x => async () => { phase("Revue"); await agent("Étudier " + x); }));',
        'await parallel(input.map(x => agent("Appel immédiat")));',
        'if (input.length && budget.remaining() > 0) await agent("Synthèse");',
      ].join('\n')));
      const result = await cli(['graph', file, '--json']);
      expect(result.code).toBe(0);
      const nodes = JSON.parse(result.stdout).nodes;
      expect(nodes).toMatchObject([
        { kind: 'agent', title: 'Liste' },
        { kind: 'parallel', detail: 'Une branche par élément', children: [
          { kind: 'lane', title: 'Pour chaque élément', children: [{ kind: 'agent', title: '{label}' }] },
        ] },
        { kind: 'parallel', children: [{ kind: 'lane', children: [{ kind: 'phase' }, { kind: 'agent', title: 'Étudier' }] }] },
        { kind: 'agent', title: 'Appel immédiat' },
        { kind: 'parallel', children: [] },
        { kind: 'condition', detail: 'input.length && budget.remaining() > 0' },
      ]);
    });
  });

  it('separates the display text of a computed prompt from opaque UTF-16 expressions', async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, 'prompts.js');
      const source = script([
        'await agent("🐿️ Relis " + titre + "\\nDonnées " + JSON.stringify(notes));',
        'await agent(`Vérifie ${a + b} avec ${sujet}`);',
        'await agent(a + b + " cas");',
        'await agent("réponse " + (a + b));',
        'await agent(a + b);',
        'await agent("texte fixe");',
        'await agent(fabrique("ne pas faire ressortir"));',
        'await agent(tag`ne pas décomposer ${nom}`);',
        'await agent("première partie " + "et suite");',
        'await agent([contexte, "Équipe 🌱", "Constats : " + JSON.stringify(revues)].join("\\n"));',
        'await agent(["Vérifie", sujet, ["puis", action].join(" ")].join(" "));',
        'await agent(["a", "b"].join());',
        'await agent(["a", ...autres].join("\\n"));',
        'await agent(["a",, "b"].join(" "));',
        'await agent(["a", "b"].join(séparateur));',
        'await agent(lignes.join("\\n"));',
        'await agent(["a", "b"].join(" ".repeat(10)));',
        'await agent(["a", "b"].join("' + 'x'.repeat(65) + '"));',
        'throw new Error("not executed");',
      ].join('\n'));
      await writeFile(file, source);
      const result = await cli(['graph', file, '--json']);
      expect(result.code).toBe(0);
      const { nodes } = JSON.parse(result.stdout);
      function preview(index: number) {
        const { prompt, promptPreview } = nodes[index].agent;
        expect(prompt).not.toHaveProperty('text');
        return promptPreview.map((part: { text: string } | { start: number; end: number }) =>
          'text' in part ? part.text : '[' + source.slice(part.start, part.end) + ']').join('');
      }
      expect(preview(0)).toBe('🐿️ Relis [titre]\nDonnées [JSON.stringify(notes)]');
      expect(preview(1)).toBe('Vérifie [a + b] avec [sujet]');
      expect(preview(2)).toBe('[a + b] cas');
      expect(preview(3)).toBe('réponse [a + b]');
      for (const i of [4, 5, 6, 7]) expect(nodes[i].agent).not.toHaveProperty('promptPreview');
      expect(nodes[5].agent.prompt.text).toBe('texte fixe');
      expect(preview(8)).toBe('première partie et suite');
      expect(preview(9)).toBe('[contexte]\nÉquipe 🌱\nConstats : [JSON.stringify(revues)]');
      expect(preview(10)).toBe('Vérifie [sujet] puis [action]');
      expect(preview(11)).toBe('a,b');
      for (const i of [12, 13, 14, 15, 16, 17]) expect(nodes[i].agent).not.toHaveProperty('promptPreview');
    });
  });

  it('shows the actual guard or binding without predicting how often a loop runs', async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, 'controls.js');
      await writeFile(file, script([
        'for (const page of pages) { if (page?.visible) await agent("review"); }',
        'for (let i = 0; i < limite; i += 2) await agent("test");',
        'for (const [id, value] of items) await agent(value);',
        'do { await agent("fix"); } while (!ready);',
        'switch (mode) { case "court": await agent("brief"); break; default: await agent("full"); }',
        'const a = actif ? await agent("yes") : null;',
        'if (await agent("private question")) await agent("follow-up");',
        'while (check()) await agent("again");',
        'if (ok /* comment */ && other) await agent("check");',
        'for (;;) { await agent("iteration"); break; }',
        'throw new Error("analysis must not execute the script");',
      ].join('\n')));
      const result = await cli(['graph', file, '--json']);
      expect(result.code).toBe(0);
      const nodes = JSON.parse(result.stdout).nodes;
      expect(nodes).toMatchObject([
        { kind: 'loop', detail: 'Pour chaque page', children: [{ kind: 'condition', detail: 'page?.visible' }] },
        { kind: 'loop', detail: 'i < limite' },
        { kind: 'loop', detail: 'Pour chaque élément' },
        { kind: 'loop', detail: '!ready' },
        { kind: 'condition', detail: 'mode', children: [{ title: 'Cas "court"' }, { title: 'Par défaut' }] },
        { kind: 'condition', detail: 'actif' },
        { kind: 'agent', title: 'private question' },
        { kind: 'condition' },
        { kind: 'loop', detail: 'Répétitions selon le script' },
        { kind: 'condition' },
        { kind: 'loop', detail: 'Répétitions selon le script' },
      ]);
      expect(nodes[7]).not.toHaveProperty('detail');
      expect(nodes[9]).not.toHaveProperty('detail');
    });
  });

  it('suggests optional scalar arguments in first-use order without running user code', async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, 'params.js');
      await writeFile(file, script(`
        const sujet = args?.sujet ?? "Réunion 🪴";
        const ratio = args["ratio"] ?? -1.25;
        if (args?.détaillé ?? true) await agent(args?.sujet ?? "Réunion 🪴");
        throw new Error("do not evaluate");
      `));
      const result = await cli(['graph', file, '--json']);
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout).inputs).toEqual([
        { name: 'sujet', defaultValue: 'Réunion 🪴' }, { name: 'ratio', defaultValue: -1.25 }, { name: 'détaillé', defaultValue: true },
      ]);
    });
  });

  it('leaves the JSON editor in charge for dynamic, conflicting or shadowed inputs', async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, 'params.js');
      for (const access of [
        'args?.sujet ?? "Other"', 'args.data', 'args?.[key] ?? 1', 'args?.objet ?? {}',
        'args?.liste ?? []', 'args?.nom ?? getName()', 'args?.prix ?? 1e400', 'args?.id ?? 9007199254740992',
        'args?.nested?.item ?? "X"', '(args) => args?.local ?? false', 'const alias = args', 'const { input } = args',
      ]) {
        await writeFile(file, script('const sujet = args?.sujet ?? "Sujet";\n' + access + ';'));
        const result = await cli(['graph', file, '--json']);
        expect(result.code, access).toBe(0);
        expect(JSON.parse(result.stdout), access).not.toHaveProperty('inputs');
      }
    });
  });

  it('describes branches and UTF-16 edits without executing the script', async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, 'wf.js');
      const source = script(`
        phase('🌿 préparation');
        await parallel([
          () => agent(('relire'), /* virgule : , */),
          () => agent(\`tester\`, { label: 'Tests', model: 'm', dw: { executor: 'codex' } }),
        ]);
        for (const x of args?.values ?? []) await agent(String(x));
        throw new Error('this script must not run');
      `);
      await writeFile(file, source);
      const { code, stdout } = await cli(['graph', file, '--format', 'json']);
      expect(code).toBe(0);
      const graph = JSON.parse(stdout);
      expect(graph.version).toBe(1);
      expect(graph.nodes.map((node: { kind: string }) => node.kind)).toEqual(['phase', 'parallel', 'loop']);
      const [read, tests] = graph.nodes[1].children.map((lane: { children: unknown[] }) => lane.children[0]);
      expect(tests.agent).toMatchObject({ label: 'Tests', model: 'm', executor: 'codex', prompt: { text: 'tester' } });
      const { fields, appendAt } = tests.agent.objects.dw;
      expect(source.slice(fields.executor.start, fields.executor.end)).toBe("'codex'");
      expect(source.slice(appendAt, appendAt + 2)).toBe(' }');
      const { prompt, options } = read.agent;
      expect(source.slice(prompt.start, prompt.end)).toBe("'relire'");
      expect(options).toMatchObject({ insert: true, end: options.start });
      expect(source[options.start]).toBe(',');
      const edited = source.slice(0, options.start) + ', { label: "Lecture" }' + source.slice(options.end);
      await writeFile(file, edited);
      const result = await cli(['graph', file, '--json']);
      expect(JSON.parse(result.stdout).nodes[1].children[0].children[0].title).toBe('Lecture');
    });
  });
});

describe('dw run', () => {
  it('runs a script on the fake executor and prints the run as JSON', async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, 'wf.js');
      await writeFile(
        file,
        script("const found = await agent('list', { schema: { type: 'object', required: ['files'], properties: { files: { type: 'array' } } } })\nreturn { found, args, text: await agent('hi') }"),
      );
      const { code, stdout, stderr } = await cli(['run', file, '--args', '{"x":1}']);
      expect(code).toBe(0);
      expect(stderr).toContain('harnais factice');
      const output = JSON.parse(stdout) as { runId: string; result: unknown; agents: unknown[] };
      expect(output.result).toEqual({ found: { files: [] }, args: { x: 1 }, text: 'fake: hi' });
      expect(output.runId).toMatch(/^wf_[0-9a-f]{12}$/);
      expect(output.agents).toHaveLength(2);
    });
  });

  it('reads --args from a file with @', async () => {
    await withTempDir(async (dir) => {
      await writeFile(join(dir, 'wf.js'), script('return args'));
      await writeFile(join(dir, 'args.json'), '{"list":[1,2]}');
      const { code, stdout } = await cli(['run', join(dir, 'wf.js'), '--args', `@${join(dir, 'args.json')}`]);
      expect(code).toBe(0);
      expect(JSON.parse(stdout).result).toEqual({ list: [1, 2] });
    });
  });

  it('prints the issues of a rejected script and exits with 1', async () => {
    await withTempDir(async (dir) => {
      await writeFile(join(dir, 'bad.js'), `${META}\nconst t = Date.now()`);
      const { code, stdout } = await cli(['run', join(dir, 'bad.js')]);
      expect(code).toBe(1);
      expect(JSON.parse(stdout).error).toMatchObject({ code: 'NONDETERMINISTIC', issues: [{ code: 'NONDETERMINISTIC', line: 2 }] });
    });
  });

  it('prints a failed run with its logs and exits with 1', async () => {
    await withTempDir(async (dir) => {
      await writeFile(join(dir, 'fail.js'), script("log('step')\nthrow new Error('nope')"));
      const { code, stdout } = await cli(['run', join(dir, 'fail.js')]);
      expect(code).toBe(1);
      expect(JSON.parse(stdout)).toMatchObject({ status: 'failed', error: { code: 'SCRIPT_ERROR' }, logs: ['step'] });
    });
  });

  it('rejects invalid --args JSON', async () => {
    const { code, stdout } = await cli(['run', 'wf.js', '--args', '{nope']);
    expect(code).toBe(1);
    expect(JSON.parse(stdout).error.code).toBe('INVALID_ARGS');
  });

  it('locates a thrown error in the submitted script for JSON and NDJSON clients', async () => {
    await withTempDir(async (dir) => {
      const filename = join(dir, 'équipe (v1) 🌿.js');
      await writeFile(filename, [META, 'function check() {', '  throw new Error("Pièce absente");', '}', 'check();'].join('\r\n'));
      for (const format of ['json', 'ndjson']) {
        const { code, stdout } = await cli(['run', filename, '--simulate', '--format', format, '--no-journal']);
        expect(code).toBe(1);
        const output = format === 'json' ? JSON.parse(stdout) : records(stdout).at(-1);
        expect(output).toMatchObject({
          status: 'failed',
          error: { code: 'SCRIPT_ERROR', issues: [{ line: 3, column: 8, message: 'Pièce absente' }] },
        });
      }
    });
  });

  it('keeps thrown values without a script stack usable without guessing a line', async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, 'message.js');
      await writeFile(file, script("throw 'Arrêt demandé';"));
      const { stdout } = await cli(['run', file, '--simulate', '--format', 'json', '--no-journal']);
      expect(JSON.parse(stdout).error.issues).toMatchObject([{
        code: 'SCRIPT_ERROR', message: 'Arrêt demandé', localizedMessage: 'Le script du workflow a échoué.', origin: 'script', locale: 'fr',
      }]);
    });
  });

  it('persists the run with --journal-dir and resumes it with --resume', async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, 'wf.js');
      await writeFile(file, script("const a = await agent('one')\nreturn [a, await agent('two ' + a)]"));
      const journalDir = join(dir, 'runs');
      const first = await cli(['run', file, '--journal-dir', journalDir]);
      expect(first.code).toBe(0);
      const run = JSON.parse(first.stdout) as { runId: string; journal: { path: string; generation: number } };
      expect(run.journal).toEqual({ path: join(journalDir, run.runId, 'journal.jsonl'), generation: 0 });

      const second = await cli(['run', file, '--journal-dir', journalDir, '--resume', run.runId]);
      expect(second.code).toBe(0);
      const resumed = JSON.parse(second.stdout) as { runId: string; result: unknown; agents: { status: string }[]; journal: unknown };
      expect(resumed.runId).toBe(run.runId);
      expect(resumed.result).toEqual(['fake: one', 'fake: two fake: one']);
      expect(resumed.agents.map((a) => a.status)).toEqual(['cached', 'cached']);
      expect(resumed.journal).toMatchObject({ generation: 1, resumed: { fromGeneration: 0, entries: 2 } });

      const missing = await cli(['run', file, '--journal-dir', journalDir, '--resume', 'wf_unknown']);
      expect(missing.code).toBe(1);
      expect(JSON.parse(missing.stdout).error.code).toBe('JOURNAL_NOT_FOUND');
    });
  });

  it('chooses executors with --executor and applies --permissions (D5)', async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, 'wf.js');
      await writeFile(file, script("return await agent('hi')"));
      const ok = await cli(['run', file, '--executor', 'fake', '--permissions', '{"executors":{"fake":{"enabled":true,"models":"*"}}}']);
      expect(ok.code).toBe(0);
      expect(ok.stderr).toBe('');
      expect(JSON.parse(ok.stdout).result).toBe('fake: hi');

      const refused = await cli(['run', file, '--executor', 'fake', '--permissions', '{"executors":{"fake":{"enabled":false,"models":"*"}}}']);
      expect(refused.code).toBe(1);
      // The refusal is thrown inside the script, which does not catch it.
      expect(JSON.parse(refused.stdout).error.message).toContain('executor "fake" is not enabled');

      const badConfig = await cli(['run', file, '--permissions', '{"executors":[]}']);
      expect(badConfig.code).toBe(1);
      expect(JSON.parse(badConfig.stdout).error.code).toBe('INVALID_ARGS');

      const unknown = await cli(['run', file, '--executor', 'unknown']);
      expect(unknown.code).toBe(2);
      expect(unknown.stderr).toContain('Harnais inconnu : unknown.');

      const codex = await cli(['run', file, '--executor', 'codex', '--permissions', '{"executors":{}}']);
      expect(codex.code).toBe(1);
      expect(JSON.parse(codex.stdout).error.message).toContain('executor "codex" is not enabled');
    });
  });

  it('prints usage on a wrong command line', async () => {
    expect((await cli([])).code).toBe(2);
    expect((await cli(['build', 'x.js'])).code).toBe(2);
    expect((await cli(['run', 'x.js', '--nope'])).code).toBe(2);
    expect((await cli(['run', 'x.js', '--resume', 'wf_x'])).code).toBe(2);
    const help = await cli(['--help']);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain('dw run <fichier>');
  });

  it('streams ordered NDJSON with a new execution id on resume and passes run options', async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, 'wf.js');
      const journalDir = join(dir, 'runs');
      await writeFile(file, script("return { total: budget.total, text: await agent('sample') }"));
      const argv = ['run', file, '--events', '--executor', 'fake', '--cwd', dir, '--concurrency', '2', '--budget', '10', '--journal-dir', journalDir];
      const first = await cli(argv);
      expect(first.code).toBe(0);
      const trace = records(first.stdout);
      expect(trace.map((line) => line.type)).toEqual(['run.start', 'agent.start', 'agent.end', 'run.end', 'run.result']);
      expect(trace.slice(0, -1).map((line) => line.seq)).toEqual([0, 1, 2, 3]);
      const runId = trace[0]?.runId as string;
      const executionId = trace[0]?.executionId as string;
      expect(executionId).toBeTruthy();
      for (const line of trace) expect(line).toMatchObject({ version: 1, runId, executionId });
      expect(trace[0]).toMatchObject({ budget: 10, concurrency: 2 });
      expect(trace[1]).toMatchObject({ cwd: dir });
      expect(trace.at(-1)).toMatchObject({ status: 'completed', exitCode: 0, result: { total: 10, text: 'fake: sample' } });

      const second = await cli([...argv, '--resume', runId]);
      const resumed = records(second.stdout);
      expect(second.code).toBe(0);
      expect(resumed[0]).toMatchObject({ runId, seq: 0, journal: { generation: 1 } });
      expect(resumed[0]?.executionId).not.toBe(executionId);
      expect(resumed[1]).toMatchObject({ type: 'agent.cached' });
    });
  });

  it('keeps partial results and allows callers to opt into a nonzero exit code', async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, 'wf.js');
      await writeFile(file, script("return parallel([() => agent('sample')])"));
      const argv = ['run', file, '--permissions', '{"executors":{"fake":{"enabled":false,"models":"*"}}}', '--events'];
      const ordinary = await cli(argv);
      expect(ordinary.code).toBe(0);
      const strict = await cli([...argv, '--fail-on-agent-error']);
      expect(strict.code).toBe(1);
      const trace = records(strict.stdout);
      expect(trace.at(-2)).toMatchObject({ type: 'run.end', status: 'completed' });
      expect(trace.at(-1)).toMatchObject({
        type: 'run.result',
        status: 'completed',
        exitCode: 1,
        result: [null],
        error: { code: 'PARTIAL_FAILURE' },
        issues: [{ combinator: 'parallel', index: 0, error: { code: 'NOT_AUTHORIZED' } }],
      });
    });
  });

  it('validates non-JSON results before completing the journal and retains the run id', async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, 'wf.js');
      const journalDir = join(dir, 'runs');
      await writeFile(file, script("await agent('sample'); return { amount: 1n };"));
      const { code, stdout } = await cli(['run', file, '--events', '--journal-dir', journalDir]);
      expect(code).toBe(1);
      const trace = records(stdout);
      const terminal = trace.at(-1);
      const runId = terminal?.runId as string;
      expect(terminal).toMatchObject({
        type: 'run.result',
        status: 'failed',
        exitCode: 1,
        executionId: trace[0]?.executionId,
        error: { code: 'OUTPUT_NOT_SERIALIZABLE', message: expect.stringContaining('$["amount"]') },
      });
      expect(trace.at(-2)).toMatchObject({ type: 'run.end', status: 'failed' });
      const journal = records(await readFile(join(journalDir, runId, 'journal.jsonl'), 'utf8'));
      expect(journal.at(-1)).toMatchObject({ type: 'end', status: 'failed' });
    });
  });

  it.each(['new Map([[1, 2]])', 'new Set([1])', 'Infinity', '(() => { let a = {}; a.a = a; return a; })()'])(
    'reports an unsupported value in the JSON CLI result (%s)', async (expression) => {
      await withTempDir(async (dir) => {
        const file = join(dir, 'wf.js');
        await writeFile(file, script(`return ${expression}`));
        const result = await cli(['run', file]);
        expect(result.code).toBe(1);
        expect(JSON.parse(result.stdout)).toMatchObject({ status: 'failed', error: { code: 'OUTPUT_NOT_SERIALIZABLE' } });
      });
    },
  );

  it('writes only one terminal NDJSON record when an option fails validation', async () => {
    const { code, stdout } = await cli(['run', 'unused.js', '--events', '--concurrency', '1.5']);
    expect(code).toBe(1);
    expect(records(stdout)).toMatchObject([{
      type: 'run.result', version: 1, status: 'failed', exitCode: 1,
      error: expect.objectContaining({
        code: 'INVALID_ARGS', message: '--concurrency must be a positive integer',
        localizedMessage: '--concurrency doit être un entier positif.', messageKey: 'cli.positiveInteger',
        params: { flag: '--concurrency' }, origin: 'runtime', locale: 'fr',
      }),
    }]);
  });

  it('reports execution timeout consistently in run.end and run.result', async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, 'wf.js');
      await writeFile(file, script('await new Promise(() => {});'));
      const { code, stdout } = await cli(['run', file, '--events', '--timeout-ms', '30']);
      expect(code).toBe(1);
      expect(records(stdout).slice(-2)).toMatchObject([
        { type: 'run.end', status: 'failed', error: { code: 'RUN_TIMEOUT' } },
        { type: 'run.result', status: 'failed', exitCode: 1, error: { code: 'RUN_TIMEOUT' } },
      ]);
    });
  });
});
