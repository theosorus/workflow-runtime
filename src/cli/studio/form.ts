import { resolve } from 'node:path';
import { terminalText } from '../terminal.js';
import type { StudioEditor, StudioForm } from './types.js';

export function defaultForm(cwd: string, script: string): StudioForm {
  return { script, cwd, executor: 'fake', model: '', args: '', budget: '5000', concurrency: '2' };
}

export function runCommand(form: StudioForm, project: string, journalDir: string): string[] {
  const script = form.script.trim();
  const cwd = form.cwd.trim();
  if (!script) throw new Error('Indique un chemin de script.');
  if (!cwd) throw new Error('Indique le dossier de travail des agents.');
  const command = form.resumeId
    ? ['resume', form.resumeId, resolve(project, script)]
    : ['run', resolve(project, script)];
  command.push('--events', '--executor', form.executor, '--cwd', resolve(project, cwd), '--journal-dir', journalDir, '--fail-on-agent-error');
  if (form.executor !== 'fake' && form.model.trim()) command.push('--model', form.model.trim());
  const args = form.args.trim();
  if (args) {
    if (args.startsWith('@')) {
      if (args.length === 1) throw new Error('Ajoute le chemin du fichier JSON après @.');
      command.push('--args', `@${resolve(project, args.slice(1))}`);
    } else {
      try {
        JSON.parse(args);
      } catch {
        throw new Error('Les arguments doivent contenir du JSON valide ou un chemin @fichier.');
      }
      command.push('--args', args);
    }
  }
  addLimit(command, form.budget, '--budget', 'Le budget');
  addLimit(command, form.concurrency, '--concurrency', 'La concurrence');
  return command;
}

function addLimit(command: string[], value: string, flag: string, label: string): void {
  const text = value.trim();
  if (text === '') return;
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text)) || Number(text) <= 0) {
    throw new Error(`${label} doit être un entier positif.`);
  }
  command.push(flag, text);
}

export function insertText(editor: StudioEditor, text: string): void {
  const cleaned = terminalText(text).replaceAll('\n', ' ');
  const available = 65_536 - editor.value.length;
  if (cleaned.length > available) {
    editor.error = 'Ce champ est limité à 65 536 caractères.';
    return;
  }
  editor.value = editor.value.slice(0, editor.cursor) + cleaned + editor.value.slice(editor.cursor);
  editor.cursor += cleaned.length;
  delete editor.error;
}

export function moveCursor(editor: StudioEditor, key: 'left' | 'right' | 'home' | 'end' | 'backspace'): void {
  const before = editor.value.slice(0, editor.cursor);
  const after = editor.value.slice(editor.cursor);
  if (key === 'home') editor.cursor = 0;
  if (key === 'end') editor.cursor = editor.value.length;
  if (key === 'right') editor.cursor += Array.from(after)[0]?.length ?? 0;
  if (key === 'left' || key === 'backspace') {
    editor.cursor -= Array.from(before).at(-1)?.length ?? 0;
    if (key === 'backspace') {
      editor.value = before.slice(0, editor.cursor) + after;
      delete editor.error;
    }
  }
}
