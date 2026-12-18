import { execFile } from 'node:child_process';
import { open, readdir, stat } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { currentLocale, plural, t, type Language } from '../i18n.js';

/**
 * What the Builder knows of a project folder before it opens a single file:
 * its tree, its instructions, its commands and its Git state. The model can
 * then read the files that matter instead of designing the workflow blind.
 * Everything is bounded, and secret files are never read.
 */

const MAX_LISTED = 250;
const MAX_WALKED = 5_000;
const MAX_DEPTH = 6;
const FILE_EXCERPT = 4_000;
const TOTAL_EXCERPTS = 12_000;

/** Folders that hold dependencies, builds or caches rather than the project itself. */
const SKIPPED = new Set([
  '.git', 'node_modules', 'dist', 'build', '.build', 'target', 'out', 'coverage', '.next', '.nuxt', '.turbo',
  '.cache', '.venv', 'venv', '__pycache__', '.mypy_cache', '.pytest_cache', '.gradle', 'DerivedData', 'Pods',
  '.idea', '.vscode', '.dw',
]);

/** Read in this order, the instructions first: they say how to work in the project. */
const KEY_FILES = [
  'AGENTS.md', 'CLAUDE.md', '.github/copilot-instructions.md', 'README.md', 'README', 'readme.md',
  'package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod', 'Package.swift', 'Makefile', 'Gemfile', 'pom.xml',
];

const SECRET = /(^|\/)(\.env(\..*)?|.*\.(pem|key|p12|pfx|keystore)|id_(rsa|ed25519|ecdsa)|.*(secret|credential|password|token).*)$/i;

export async function describeProject(root: string, locale: Language = currentLocale()): Promise<string> {
  const [git, files] = await Promise.all([gitState(root, locale), listFiles(root)]);
  const sections = [
    t('builder.project.root', { root }, locale),
    git ?? await notARepository(root, locale),
    tree(files.paths, files.complete, locale),
    await keyFiles(root, files.paths, locale),
  ].filter((section) => section !== '');
  return sections.join('\n\n');
}

function run(args: string[], cwd: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, encoding: 'utf8', timeout: 3_000, maxBuffer: 4 << 20 }, (error, stdout) => {
      resolve(error ? undefined : stdout);
    });
  });
}

export async function isGitRepository(root: string): Promise<boolean> {
  return (await run(['rev-parse', '--is-inside-work-tree'], root))?.trim() === 'true';
}

/** A workspace often gathers several repositories: say which, since a worktree needs one. */
async function notARepository(root: string, locale: Language): Promise<string> {
  const nested: string[] = [];
  const visit = async (folder: string, depth: number): Promise<void> => {
    const entries = await readdir(join(root, folder), { withFileTypes: true }).catch(() => []);
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() || SKIPPED.has(entry.name) || nested.length >= 20) continue;
      const path = folder === '' ? entry.name : `${folder}/${entry.name}`;
      if (await stat(join(root, path, '.git')).then(() => true, () => false)) nested.push(`${path}/`);
      else if (depth < 2) await visit(path, depth + 1);
    }
  };
  await visit('', 1);
  return [
    t('builder.project.notGit', {}, locale),
    ...(nested.length ? [t('builder.project.nested', { repositories: nested.join(', ') }, locale)] : []),
  ].join('\n');
}

async function gitState(root: string, locale: Language): Promise<string | undefined> {
  if ((await run(['rev-parse', '--is-inside-work-tree'], root))?.trim() !== 'true') return undefined;
  const [branch, status, log] = await Promise.all([
    run(['branch', '--show-current'], root),
    run(['status', '--porcelain'], root),
    run(['log', '-5', '--format=%s'], root),
  ]);
  const changed = status?.split('\n').filter(Boolean).length ?? 0;
  const commits = log?.split('\n').filter(Boolean) ?? [];
  return [
    t('builder.project.git', {
      branch: branch?.trim() || t('builder.project.detached', {}, locale),
      changes: changed === 0 ? t('builder.project.clean', {}, locale) : plural(changed, 'builder.project.changed', {}, locale),
    }, locale),
    ...(commits.length ? [t('builder.project.lastCommits', {}, locale), ...commits.map((subject) => `- ${subject.slice(0, 120)}`)] : []),
  ].join('\n');
}

/** Git's own list when there is one, so that ignored files stay out. */
async function listFiles(root: string): Promise<{ paths: string[]; complete: boolean }> {
  const tracked = await run(['ls-files', '--cached', '--others', '--exclude-standard', '-z'], root);
  if (tracked !== undefined) {
    const paths = tracked.split('\0').filter((path) => path !== '' && !path.split('/').some((part) => SKIPPED.has(part)));
    return { paths: paths.slice(0, MAX_WALKED).sort(), complete: paths.length <= MAX_WALKED };
  }
  const paths: string[] = [];
  let complete = true;
  const walk = async (folder: string, depth: number): Promise<void> => {
    if (depth > MAX_DEPTH) { complete = false; return; }
    const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (paths.length >= MAX_WALKED) { complete = false; return; }
      if (entry.isSymbolicLink() || SKIPPED.has(entry.name) || entry.name === '.DS_Store') continue;
      const path = join(folder, entry.name);
      if (entry.isDirectory()) await walk(path, depth + 1);
      else if (entry.isFile()) paths.push(relative(root, path).split(sep).join('/'));
    }
  };
  await walk(root, 0);
  return { paths, complete };
}

/** Every file of a small project. For a large one, the shallow files and a count per folder. */
function tree(paths: string[], complete: boolean, locale: Language): string {
  if (paths.length === 0) return t('builder.project.empty', {}, locale);
  const total = plural(paths.length, 'builder.project.fileTotal', { suffix: complete ? '' : '+' }, locale);
  if (paths.length <= MAX_LISTED) return `${t('builder.project.files', { total }, locale)}\n${paths.join('\n')}`;
  const counts = new Map<string, number>();
  for (const path of paths) {
    const parts = path.split('/');
    if (parts.length > 2) {
      const folder = parts.slice(0, 2).join('/') + '/';
      counts.set(folder, (counts.get(folder) ?? 0) + 1);
    }
  }
  const shallow = paths.filter((path) => path.split('/').length <= 2).slice(0, MAX_LISTED);
  const folders = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 60).map(([folder, count]) => t('builder.project.folderCount', { folder, count }, locale));
  return `${t('builder.project.partial', { total }, locale)}\n${[...shallow, ...folders].join('\n')}`;
}

async function keyFiles(root: string, paths: string[], locale: Language): Promise<string> {
  const present = new Set(paths);
  const excerpts: string[] = [];
  let budget = TOTAL_EXCERPTS;
  for (const name of KEY_FILES) {
    if (budget <= 0) break;
    if (!present.has(name) || SECRET.test(name)) continue;
    // A manifest is parsed whole, then reduced to what says how to build and test.
    const text = await readStart(join(root, name), name === 'package.json' ? 256_000 : Math.min(FILE_EXCERPT, budget));
    if (text === undefined || text.trim() === '') continue;
    const content = name === 'package.json' ? summarizePackage(text).slice(0, Math.min(FILE_EXCERPT, budget)) : text;
    budget -= content.length;
    excerpts.push(`--- ${name}${content.length >= FILE_EXCERPT ? ` (${t('builder.project.beginning', {}, locale)})` : ''}\n${content.trimEnd()}`);
  }
  return excerpts.length ? `${t('builder.project.keyFiles', {}, locale)}\n${excerpts.join('\n\n')}` : '';
}

async function readStart(path: string, limit: number): Promise<string | undefined> {
  const info = await stat(path).catch(() => undefined);
  if (!info?.isFile()) return undefined;
  const handle = await open(path, 'r').catch(() => undefined);
  if (!handle) return undefined;
  try {
    const buffer = Buffer.alloc(Math.min(limit, info.size));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const bytes = buffer.subarray(0, bytesRead);
    if (bytes.includes(0)) return undefined;
    return bytes.toString('utf8').replace(/\uFFFD+$/, '');
  } finally {
    await handle.close();
  }
}

/** The commands and dependencies say how the project is built and tested. */
function summarizePackage(text: string): string {
  try {
    const manifest = JSON.parse(text) as Record<string, unknown>;
    const pick = (key: string) => manifest[key] === undefined ? [] : [`"${key}": ${JSON.stringify(manifest[key])}`];
    const names = (key: string) => {
      const value = manifest[key];
      return value && typeof value === 'object' ? [`"${key}": ${JSON.stringify(Object.keys(value as object))}`] : [];
    };
    return ['name', 'type', 'workspaces', 'scripts'].flatMap(pick)
      .concat(names('dependencies'), names('devDependencies')).join('\n');
  } catch {
    return text;
  }
}
