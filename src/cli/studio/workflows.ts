import { lstat, opendir } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { oneLine } from '../terminal.js';
import type { WorkflowChoice } from './types.js';

const WORKFLOW_SUFFIX = '.workflow.js';
const MAX_DEPTH = 4;
const MAX_DIRECTORIES = 64;
const MAX_ENTRIES = 4_096;
const MAX_ENTRIES_PER_DIRECTORY = 512;
const MAX_WORKFLOWS = 128;

interface ScanDirectory {
  path: string;
  depth: number;
}

/** Finds workflow filenames without reading or evaluating their contents. */
export async function findWorkflows(cwd: string): Promise<WorkflowChoice[]> {
  const root = resolve(cwd);
  const preferred = await preferredDirectories(root);
  const queue: ScanDirectory[] = [...preferred, { path: '', depth: 0 }];
  const scheduled = new Set(queue.map(({ path }) => path));
  const choices: WorkflowChoice[] = [];
  if ((await lstat(join(root, 'workflow.js')).catch(() => undefined))?.isFile()) {
    choices.push({ path: 'workflow.js', label: 'workflow' });
  }
  let visited = 0;

  for (const directory of queue) {
    if (visited >= MAX_ENTRIES || choices.length >= MAX_WORKFLOWS) break;
    const path = join(root, directory.path);
    // The entry can disappear or change type while waiting in the queue.
    if (directory.depth !== 0 && !(await isDirectory(path))) continue;
    const listing = await opendir(path).catch(() => undefined);
    if (!listing) continue;
    const children: string[] = [];
    const matches: string[] = [];
    const allowance = Math.min(MAX_ENTRIES_PER_DIRECTORY, MAX_ENTRIES - visited);
    let listed = 0;
    try {
      for await (const entry of listing) {
        listed++;
        if (!entry.name.startsWith('.') && entry.name.toLowerCase() !== 'node_modules') {
          const relative = join(directory.path, entry.name);
          if (entry.isDirectory() && directory.depth < MAX_DEPTH) {
            children.push(relative);
          } else if (entry.isFile() && entry.name.endsWith(WORKFLOW_SUFFIX)) {
            matches.push(relative);
          }
        }
        if (listed >= allowance) break;
      }
    } catch {
      // Keep the candidates already seen if a directory becomes unreadable.
    }
    visited += listed;
    for (const relative of matches.sort()) {
      if (choices.length >= MAX_WORKFLOWS) break;
      const stem = basename(relative, WORKFLOW_SUFFIX);
      choices.push({
        path: relative,
        label: oneLine(stem) || 'Workflow',
      });
    }
    for (const relative of children.sort()) {
      if (queue.length >= MAX_DIRECTORIES) break;
      if (scheduled.has(relative)) continue;
      scheduled.add(relative);
      queue.push({ path: relative, depth: directory.depth + 1 });
    }
  }

  return choices.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
}

async function preferredDirectories(root: string): Promise<ScanDirectory[]> {
  const [workflows, scripts] = await Promise.all([
    isDirectory(join(root, 'workflows')),
    isDirectory(join(root, 'scripts')),
  ]);
  const directories: ScanDirectory[] = [];
  if (workflows) directories.push({ path: 'workflows', depth: 1 });
  const fixtures = join('scripts', 'fixtures');
  if (scripts && await isDirectory(join(root, fixtures))) directories.push({ path: fixtures, depth: 2 });
  return directories;
}

async function isDirectory(path: string): Promise<boolean> {
  return (await lstat(path).catch(() => undefined))?.isDirectory() ?? false;
}
