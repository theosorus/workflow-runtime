import { stripVTControlCharacters } from 'node:util';
import { currentLocale, localeTag, t, type Language } from '../i18n.js';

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

const numbers: Record<Language, Intl.NumberFormat> = {
  fr: new Intl.NumberFormat('fr-FR'),
  en: new Intl.NumberFormat('en-US'),
};
const dollars: Record<Language, Intl.NumberFormat> = {
  fr: new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 6 }),
  en: new Intl.NumberFormat('en-US', { maximumFractionDigits: 6 }),
};
const decimals: Record<Language, Intl.NumberFormat> = {
  fr: new Intl.NumberFormat('fr-FR', { minimumFractionDigits: 1, maximumFractionDigits: 1 }),
  en: new Intl.NumberFormat('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 }),
};
const dates: Record<Language, Intl.DateTimeFormat> = {
  fr: new Intl.DateTimeFormat('fr-FR', { dateStyle: 'short', timeStyle: 'short' }),
  en: new Intl.DateTimeFormat('en-US', { dateStyle: 'short', timeStyle: 'short' }),
};

export function count(value: number, locale: Language = currentLocale()): string {
  return numbers[locale].format(value);
}

export function quantity(value: number, singular: string, plural = singular + 's', locale: Language = currentLocale()): string {
  const category = new Intl.PluralRules(localeTag(locale)).select(value);
  return `${count(value, locale)} ${category === 'one' ? singular : plural}`;
}

export function cost(value: number, locale: Language = currentLocale()): string {
  if (value > 0 && value < 0.000001) return `< ${dollars[locale].format(0.000001)} USD`;
  return `${dollars[locale].format(value)} USD`;
}

export function duration(ms: number, locale: Language = currentLocale()): string {
  if (ms < 1000) return `${count(Math.round(ms), locale)} ms`;
  if (ms < 60_000) return `${decimals[locale].format(ms / 1000)} s`;
  const seconds = Math.floor(ms / 1000);
  return `${count(Math.floor(seconds / 60), locale)} min ${count(seconds % 60, locale)} s`;
}

export function dateTime(value: number, locale: Language = currentLocale()): string {
  return dates[locale].format(value);
}

export function textBlock(value: unknown, locale: Language = currentLocale()): string {
  if (typeof value === 'string') return terminalText(value).trimEnd() || t('format.emptyString', {}, locale);
  return terminalText(JSON.stringify(value, null, 2) ?? t('format.noResult', {}, locale));
}

export function indent(text: string): string {
  return text.split('\n').map((line) => line ? `  ${line}` : '').join('\n');
}
