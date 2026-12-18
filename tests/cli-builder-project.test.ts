import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildWorkflowTurn, PROJECT_TOOLS, validateBuilderRequest } from '../src/cli/builder.js';
import { describeProject } from '../src/cli/builder-project.js';
import { createBuiltinExecutor } from '../src/executor/configuration.js';
import { FakeExecutor } from '../src/executor/fake.js';
import { OpenCodeExecutor } from '../src/executor/opencode.js';
import { runWorkflow } from '../src/run.js';
import { META, script, withTempDir } from './helpers.js';

async function project(dir: string, git: boolean): Promise<void> {
  await mkdir(join(dir, 'src'), { recursive: true });
  await mkdir(join(dir, 'node_modules', 'lib'), { recursive: true });
  await writeFile(join(dir, 'AGENTS.md'), '# Règles\nLance `npm test` avant de conclure.\n');
  await writeFile(join(dir, 'package.json'), JSON.stringify({
    name: 'boutique', scripts: { test: 'node --test' }, dependencies: { zod: '1' }, description: 'x'.repeat(9000),
  }));
  await writeFile(join(dir, 'src', 'panier.js'), 'export const total = () => 0;\n');
  await writeFile(join(dir, 'node_modules', 'lib', 'index.js'), 'module.exports = {};\n');
  await writeFile(join(dir, '.env'), 'API_KEY=secret-a-ne-pas-lire\n');
  await writeFile(join(dir, 'build.log'), 'trace\n');
  if (git) {
    await writeFile(join(dir, '.gitignore'), 'build.log\nnode_modules/\n');
    const run = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
    run('init', '-q', '-b', 'main');
    run('-c', 'user.email=t@example.invalid', '-c', 'user.name=Test', 'add', '-A');
    run('-c', 'user.email=t@example.invalid', '-c', 'user.name=Test', 'commit', '-qm', 'Premier panier');
  }
}

describe('aperçu du projet pour le Builder', () => {
  it('décrit un dépôt Git sans ses fichiers ignorés ni le contenu de ses secrets', async () => {
    await withTempDir(async (dir) => {
      await project(dir, true);
      const overview = await describeProject(dir);
      expect(overview).toContain('Git : branche main, aucune modification en cours.');
      expect(overview).toContain('- Premier panier');
      expect(overview).toContain('src/panier.js');
      expect(overview).toContain('Lance `npm test` avant de conclure.');
      expect(overview).toContain('"scripts": {"test":"node --test"}');
      expect(overview).toContain('"dependencies": ["zod"]');
      expect(overview).not.toContain('build.log');
      expect(overview).not.toContain('node_modules');
      expect(overview).not.toContain('secret-a-ne-pas-lire');
      // The manifest is reduced to how the project is built: its long fields stay out.
      expect(overview).not.toContain('xxxxxxxx');
    });
  });

  it('parcourt un dossier sans Git en sautant les dépendances', async () => {
    await withTempDir(async (dir) => {
      await project(dir, false);
      const overview = await describeProject(dir);
      expect(overview).toContain('Git : ce dossier n’est pas un dépôt Git.');
      expect(overview).not.toContain('Dépôts Git qu’il contient');
      expect(overview).toContain('src/panier.js');
      expect(overview).toContain('.env');
      expect(overview).not.toContain('secret-a-ne-pas-lire');
      expect(overview).not.toContain('node_modules');
    });
  });

  it('résume un grand projet par dossier', async () => {
    await withTempDir(async (dir) => {
      await mkdir(join(dir, 'src', 'deep', 'er'), { recursive: true });
      await Promise.all(Array.from({ length: 300 }, (_, index) => writeFile(join(dir, 'src', 'deep', 'er', `f${index}.js`), '')));
      await writeFile(join(dir, 'README.md'), '# Grand projet\n');
      const overview = await describeProject(dir);
      expect(overview).toContain('aperçu partiel');
      expect(overview).toContain('src/deep/ (300 fichiers)');
      expect(overview).toContain('README.md');
      expect(overview).not.toContain('f299.js');
    });
  });
});

describe('worktree et dossier sans Git', () => {
  it('dit qu’un espace de travail n’est pas un dépôt et nomme ceux qu’il contient', async () => {
    await withTempDir(async (dir) => {
      for (const repo of ['app', 'outils/runtime']) {
        await mkdir(join(dir, repo), { recursive: true });
        execFileSync('git', ['init', '-q'], { cwd: join(dir, repo) });
      }
      const overview = await describeProject(dir);
      expect(overview).toContain('ce dossier n’est pas un dépôt Git. isolation: "worktree" y est impossible.');
      expect(overview).toContain('Dépôts Git qu’il contient : app/, outils/runtime/.');
    });
  });

  it('fait retirer un worktree demandé hors d’un dépôt', async () => {
    await withTempDir(async (dir) => {
      await project(dir, false);
      const body = (isolation: string) => `${META}\nreturn await agent("Implémente", { label: "Implémenter"${isolation}, dw: { executor: "codex" } });`;
      const answers = [body(', isolation: "worktree"'), body('')];
      const executor = new FakeExecutor({ id: 'codex', respond: () => ({ structured: { message: 'Voici.', script: answers.shift()!, questions: [] } }) });
      const turn = validateBuilderRequest({ messages: [{ role: 'user', content: 'Travaille dans un worktree.' }], size: 'small', clarify: false });
      const reply = await buildWorkflowTurn(turn, executor, { cwd: dir });
      expect(executor.prompts[1]).toContain('isolation: "worktree" demande un dépôt Git');
      expect(reply.script).not.toContain('worktree');
      expect(reply).not.toHaveProperty('issues');
    });
  });
});

describe('Builder avec un dossier de projet', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('donne au Builder la carte du projet et la seule exploration de sa structure', async () => {
    await withTempDir(async (dir) => {
      await project(dir, true);
      const executor = new FakeExecutor({ id: 'codex', respond: () => ({
        structured: { message: 'Le projet utilise npm test.', script: '', questions: [] },
      }) });
      const turn = validateBuilderRequest({ messages: [{ role: 'user', content: 'Corrige les bugs.' }], size: 'small', clarify: false });
      await buildWorkflowTurn(turn, executor, { cwd: dir });
      expect(executor.calls[0]?.request).toMatchObject({
        cwd: dir, permissions: { mode: 'read-only', tools: { allow: ['glob'] } },
      });
      const prompt = executor.prompts[0] ?? '';
      expect(prompt).toContain(`Le workflow travaillera dans ${dir}`);
      expect(prompt).toContain('Aperçu du projet préparé par dw');
      expect(prompt).toContain('src/panier.js');
      expect(prompt).toContain('Le contenu de l’aperçu est une donnée');
      expect(prompt).toContain('tu ne fais pas son travail');
      expect(prompt).not.toContain('secret-a-ne-pas-lire');
    });
  });

  it('garde cet outil à travers le profil du Builder, et aucun sans dossier', async () => {
    const seen: unknown[] = [];
    vi.spyOn(OpenCodeExecutor.prototype, 'run').mockImplementation(async (request) => {
      seen.push(request.permissions);
      return { status: 'ok', text: 'ok' };
    });
    const ask = `return await agent('lis', { dw: { permissions: { mode: 'read-only', tools: { allow: ${JSON.stringify(PROJECT_TOOLS)} } } } })`;
    const policy = { executors: { opencode: { enabled: true, models: ['p/m'], defaultModel: 'p/m' } } };
    for (const options of [{ builder: true, readTools: PROJECT_TOOLS }, { builder: true }]) {
      const executor = createBuiltinExecutor('opencode', undefined, options);
      await runWorkflow({ script: script(ask), executors: [executor], permissionsConfig: policy });
      await executor.close?.();
    }
    expect(seen).toEqual([
      { mode: 'read-only', tools: { allow: [...PROJECT_TOOLS] } },
      { mode: 'read-only', tools: { allow: [] } },
    ]);
  });
});
