import { stripVTControlCharacters } from 'node:util';

const tones = {
  accent: 36,
  heading: 1,
  subtle: 2,
  success: 32,
  warning: 33,
  error: 31,
} as const;

export type Tone = keyof typeof tones;
export type Paint = (text: string, tone: Tone) => string;

export function palette(color: boolean): Paint {
  return color ? (text, tone) => `\u001b[${tones[tone]}m${text}\u001b[0m` : (text) => text;
}

/** Provider, script and path text is data, even in a color-enabled terminal. */
export function terminalText(value: string): string {
  return stripVTControlCharacters(value)
    .replace(/\r\n/g, '\n')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/\t/g, '  ');
}

export function oneLine(value: string): string {
  return terminalText(value).replace(/\s+/gu, ' ').trim();
}

export function heading(paint: Paint, title: string): string {
  return paint(`▰  ${title}`, 'heading');
}

export function clip(value: string, length: number): string {
  const characters = Array.from(value);
  return characters.length > length ? `${characters.slice(0, length - 1).join('')}…` : value;
}

export function shellArg(value: string): string {
  return /^[A-Za-z0-9_.\/-]+$/.test(value) ? value : "'" + value.replaceAll("'", "'\\''") + "'";
}

const frenchNumber = new Intl.NumberFormat('fr-FR');
const dollars = new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 6 });

export function count(value: number): string {
  return frenchNumber.format(value);
}

export function quantity(value: number, singular: string, plural = singular + 's'): string {
  return `${count(value)} ${value > 1 ? plural : singular}`;
}

export function cost(value: number): string {
  if (value > 0 && value < 0.000001) return '< 0,000001 USD';
  return `${dollars.format(value)} USD`;
}

export function duration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1).replace('.', ',')} s`;
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}

export function textBlock(value: unknown): string {
  if (typeof value === 'string') return terminalText(value).trimEnd() || 'Chaîne vide';
  return terminalText(JSON.stringify(value, null, 2) ?? 'Aucun résultat');
}

export function indent(text: string): string {
  return text.split('\n').map((line) => line ? `  ${line}` : '').join('\n');
}
