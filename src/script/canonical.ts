import { agentCalls, literalEntries, literalText, property, type AnyNode, type LiteralEntry } from './ast.js';
import { canonicalExecutorId, EXECUTOR_ALIAS } from './dw-options.js';
import { analyzeScript } from './load.js';

interface Edit {
  start: number;
  end: number;
  text: string;
}

/**
 * Writes the literal dw options of a valid script under their canonical
 * names: `harness` becomes `executor` (or goes away next to one), and short
 * harness ids get their full form. Everything else stays byte for byte.
 */
export function canonicalizeHarnessOptions(source: string): string {
  const { program } = analyzeScript(source, {});
  const edits: Edit[] = [];
  for (const { options } of agentCalls(program as unknown as AnyNode)) {
    const fields = literalEntries(property(options, 'dw'));
    if (!fields || fields.filter((field) => field.name === EXECUTOR_ALIAS).length > 1) continue;
    const executor = fields.findLast((field) => field.name === 'executor');
    for (const [index, field] of fields.entries()) {
      if (field.name !== EXECUTOR_ALIAS) continue;
      if (executor) edits.push(removal(fields, index));
      else if (field.entry['shorthand']) edits.push({ start: field.entry.start, end: field.entry.start, text: 'executor: ' });
      else edits.push({ start: field.key.start, end: field.key.end, text: field.entry['computed'] ? '"executor"' : 'executor' });
    }
    const chosen = executor ?? fields.findLast((field) => field.name === EXECUTOR_ALIAS);
    const id = literalText(chosen?.value);
    if (chosen && id !== undefined && canonicalExecutorId(id) !== id) {
      edits.push({ start: chosen.value.start, end: chosen.value.end, text: JSON.stringify(canonicalExecutorId(id)) });
    }
  }
  // Agent calls can be nested in the arguments of another: apply from the end.
  return edits.sort((a, b) => b.start - a.start)
    .reduce((text, { start, end, text: replacement }) => text.slice(0, start) + replacement + text.slice(end), source);
}

/** Range of a field with the comma that separates it from its neighbour. */
function removal(fields: LiteralEntry[], index: number): Edit {
  const { entry } = fields[index]!;
  const next = fields[index + 1];
  if (next) return { start: entry.start, end: next.entry.start, text: '' };
  return { start: fields[index - 1]?.entry.end ?? entry.start, end: entry.end, text: '' };
}
