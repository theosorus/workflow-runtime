import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findWorkflows } from '../src/cli/studio/workflows.js';
import { withTempDir } from './helpers.js';

async function addFile(root: string, ...parts: string[]): Promise<void> {
  const file = join(root, ...parts);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, 'This file is intentionally not executable JavaScript.');
}

describe('studio workflow discovery', () => {
  it('lists conventional workflow paths in stable order without requiring valid script contents', async () => {
    await withTempDir(async (dir) => {
      await addFile(dir, 'workflows', 'saved', 'relecture.workflow.js');
      await addFile(dir, 'scripts', 'fixtures', 'mini-pipeline.workflow.js');
      await addFile(dir, 'z.workflow.js');
      await addFile(dir, 'workflow.js');
      await addFile(dir, 'normal.js');
      await addFile(dir, 'workflows', 'normal.js');
      await addFile(dir, 'z.workflow.js.bak');
      await addFile(dir, 'nested', '1', '2', '3', '4', '5', 'far.workflow.js');
      await expect(findWorkflows(dir)).resolves.toEqual([
        { path: join('scripts', 'fixtures', 'mini-pipeline.workflow.js'), label: 'mini-pipeline' },
        { path: 'workflow.js', label: 'workflow' },
        { path: join('workflows', 'saved', 'relecture.workflow.js'), label: 'relecture' },
        { path: 'z.workflow.js', label: 'z' },
      ]);
    });
  });

  it('skips hidden files and dependency directories', async () => {
    await withTempDir(async (base) => {
      const project = join(base, 'project');
      await addFile(project, 'local', 'available.workflow.js');
      for (const directory of ['.git', '.dw', '.hidden', 'node_modules']) {
        await addFile(project, directory, 'hidden.workflow.js');
      }
      await addFile(project, '.hidden.workflow.js');
      await expect(findWorkflows(project)).resolves.toEqual([
        { path: join('local', 'available.workflow.js'), label: 'available' },
      ]);
    });
  });

  it.skipIf(process.platform === 'win32')('does not follow symlinks, even at preferred paths', async () => {
    await withTempDir(async (base) => {
      const project = join(base, 'project');
      const external = join(base, 'external');
      await addFile(external, 'fixtures', 'hidden.workflow.js');
      await addFile(project, 'local', 'available.workflow.js');
      await symlink(external, join(project, 'scripts'), 'dir');
      await symlink(external, join(project, 'workflows'), 'dir');
      await symlink(join(external, 'fixtures', 'hidden.workflow.js'), join(project, 'alias.workflow.js'), 'file');
      await expect(findWorkflows(project)).resolves.toEqual([
        { path: join('local', 'available.workflow.js'), label: 'available' },
      ]);
    });
  });

  it('bounds the walk while still visiting the conventional workflow directories', async () => {
    await withTempDir(async (dir) => {
      await addFile(dir, 'workflows', 'important.workflow.js');
      await addFile(dir, 'scripts', 'fixtures', 'example.workflow.js');
      for (let i = 0; i < 68; i++) {
        await mkdir(join(dir, `src-${String(i).padStart(3, '0')}`));
      }
      await addFile(dir, 'src-067', 'outside-window.workflow.js');
      const workflows = await findWorkflows(dir);
      expect(workflows.map((workflow) => workflow.path)).toEqual([
        join('scripts', 'fixtures', 'example.workflow.js'),
        join('workflows', 'important.workflow.js'),
      ]);
    });
  });

  it('returns an empty selection for an empty or missing workspace', async () => {
    await withTempDir(async (dir) => {
      await expect(findWorkflows(dir)).resolves.toEqual([]);
      await expect(findWorkflows(join(dir, 'missing'))).resolves.toEqual([]);
    });
  });
});
