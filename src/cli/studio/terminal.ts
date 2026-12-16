import type { Readable, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { terminalText } from '../terminal.js';

type RawMode = boolean | 'raw' | 'io';

export type TerminalInput = Readable & {
  isTTY?: boolean;
  isRaw?: boolean;
  rawMode?: RawMode;
  setRawMode(mode: RawMode): unknown;
};

export type TerminalOutput = Writable & {
  isTTY?: boolean;
  columns?: number;
  rows?: number;
};

export interface TerminalSize {
  columns: number;
  rows: number;
}

export type TerminalKey =
  | 'up' | 'down' | 'left' | 'right' | 'tab' | 'shift-tab'
  | 'enter' | 'escape' | 'home' | 'end' | 'page-up' | 'page-down'
  | 'backspace' | 'ctrl-c' | 'ctrl-d';

export type TerminalEvent =
  | { type: 'key'; key: TerminalKey }
  | { type: 'mouse'; action: 'click' | 'wheel-up' | 'wheel-down'; column: number; row: number }
  | { type: 'text'; text: string; paste?: true };

export type TerminalClose = { reason: 'closed' | 'eof' | 'aborted' } | { reason: 'error'; error: Error };

export interface TerminalSessionOptions {
  input: TerminalInput;
  output: TerminalOutput;
  onInput(event: TerminalEvent): void;
  onResize?(size: TerminalSize): void;
  onClose?(event: TerminalClose): void;
  signal?: AbortSignal;
  mouse?: boolean;
}

const ESC = '\u001b';
const ENTER_SCREEN = ESC + '[?1049h' + ESC + '[?25l' + ESC + '[?2004h';
const LEAVE_SCREEN = ESC + '[?2004l' + ESC + '[0m' + ESC + '[?1049l' + ESC + '[?25h';
const ENABLE_MOUSE = ESC + '[?1006h' + ESC + '[?1000h';
const DISABLE_MOUSE = ESC + '[?1000l' + ESC + '[?1006l';
const PASTE_END = ESC + '[201~';
const ESCAPE_TIMEOUT_MS = 60;

const singleKeys: Readonly<Record<string, TerminalKey>> = {
  '\u0003': 'ctrl-c',
  '\u0004': 'ctrl-d',
  '\b': 'backspace',
  '\u007f': 'backspace',
  '\t': 'tab',
  '\n': 'enter',
  '\r': 'enter',
};

const navigationKeys: Readonly<Record<string, TerminalKey>> = {
  A: 'up',
  B: 'down',
  C: 'right',
  D: 'left',
  F: 'end',
  H: 'home',
  Z: 'shift-tab',
};

const numberedKeys: Readonly<Record<string, TerminalKey>> = {
  '1': 'home',
  '4': 'end',
  '5': 'page-up',
  '6': 'page-down',
  '7': 'home',
  '8': 'end',
};

interface EscapeSequence {
  length: number;
  event?: TerminalEvent;
  beginPaste?: boolean;
}

function escapeSequence(input: string): EscapeSequence | undefined {
  if (input.length < 2) return undefined;
  const marker = input[1];
  if (marker === ESC) return { length: 1, event: { type: 'key', key: 'escape' } };
  const body = input.slice(2);
  if (marker === ']' || marker === 'P' || marker === '^' || marker === '_' || marker === 'X') {
    const ending = /\u0007|\u001b\\/u.exec(body);
    const interrupt = /[\u0003\u0004]/u.exec(body);
    // An interrupted terminal report must not swallow the user's quit key.
    if (interrupt && (ending === null || interrupt.index < ending.index)) return { length: interrupt.index + 2 };
    return ending === null ? undefined : { length: ending.index + ending[0].length + 2 };
  }
  if (marker !== '[' && marker !== 'O') {
    // ESC plus a printable character is conventionally Alt. Consume that
    // character without turning it into an independent command.
    const point = input.codePointAt(1) as number;
    return { length: point < 0x20 ? 1 : point > 0xffff ? 3 : 2 };
  }
  const match = /^[\u0020-\u003f]*[\u0040-\u007e]/u.exec(body);
  if (match === null) {
    const invalid = body.search(/[^\u0020-\u003f]/u);
    return invalid === -1 ? undefined : { length: invalid + 2 };
  }

  const sequence = match[0];
  const length = sequence.length + 2;
  if (marker === '[' && sequence === '200~') return { length, beginPaste: true };
  const mouse = marker === '[' && /^<(\d+);(\d+);(\d+)M$/u.exec(sequence);
  if (mouse) {
    const encoded = Number(mouse[1]);
    const column = Number(mouse[2]);
    const row = Number(mouse[3]);
    if (![encoded, column, row].every(Number.isSafeInteger) || encoded > 127 || column < 1 || row < 1) return { length };
    const button = encoded & ~28; // Ignore Shift, Alt and Ctrl modifier bits.
    const action = button === 0 ? 'click' : button === 64 ? 'wheel-up' : button === 65 ? 'wheel-down' : undefined;
    return action === undefined ? { length } : { length, event: { type: 'mouse', action, column, row } };
  }
  const navigation = /^[\d;]*([ABCDFHZ])$/u.exec(sequence);
  const numbered = /^(\d+)(?:;\d+)*~$/u.exec(sequence);
  const key = navigation?.[1] ? navigationKeys[navigation[1]] : numbered?.[1] ? numberedKeys[numbered[1]] : undefined;
  return key === undefined ? { length } : { length, event: { type: 'key', key } };
}

/** Incrementally decodes UTF-8, xterm control sequences and bracketed paste. */
export class TerminalInputDecoder {
  private readonly decoder = new StringDecoder('utf8');
  private pending = '';
  private paste: string[] | undefined;

  get awaitsEscape(): boolean {
    return this.paste === undefined && this.pending === ESC;
  }

  flushEscape(): TerminalEvent | undefined {
    if (!this.awaitsEscape) return undefined;
    this.pending = '';
    return { type: 'key', key: 'escape' };
  }

  write(chunk: string | Uint8Array): TerminalEvent[] {
    this.pending += typeof chunk === 'string' ? this.decoder.end() + chunk : this.decoder.write(chunk);
    const events: TerminalEvent[] = [];
    let offset = 0;
    while (offset < this.pending.length) {
      if (this.paste) {
        const end = this.pending.indexOf(PASTE_END, offset);
        if (end < 0) {
          // Retain only a trailing fragment that could be the end delimiter.
          let length = Math.min(PASTE_END.length - 1, this.pending.length - offset);
          while (length > 0 && !this.pending.endsWith(PASTE_END.slice(0, length))) length--;
          const complete = this.pending.length - length;
          if (complete > offset) this.paste.push(this.pending.slice(offset, complete));
          offset = complete;
          break;
        }
        this.paste.push(this.pending.slice(offset, end));
        const text = terminalText(this.paste.join('')).replaceAll('\n', ' ');
        events.push({ type: 'text', text, paste: true });
        this.paste = undefined;
        offset = end + PASTE_END.length;
        continue;
      }
      if (this.pending[offset] === ESC) {
        const sequence = escapeSequence(this.pending.slice(offset));
        if (sequence === undefined) break;
        if (sequence.event) events.push(sequence.event);
        if (sequence.beginPaste) this.paste = [];
        offset += sequence.length;
        continue;
      }
      const point = this.pending.codePointAt(offset) as number;
      const character = String.fromCodePoint(point);
      const key = singleKeys[character];
      if (key !== undefined) events.push({ type: 'key', key });
      else if (terminalText(character) !== '') events.push({ type: 'text', text: character });
      offset += character === '\r' && this.pending[offset + 1] === '\n' ? 2 : character.length;
    }
    this.pending = this.pending.slice(offset);
    return events;
  }
}

/** Owns raw mode, display modes and listeners for one interactive session. */
export class TerminalSession {
  private readonly decoder = new TerminalInputDecoder();
  private readonly mouse: boolean;
  private state: 'idle' | 'active' | 'closed' = 'idle';
  private previousRawMode: RawMode = false;
  private wasFlowing = false;
  private entered = false;
  private escapeTimer: ReturnType<typeof setTimeout> | undefined;
  private backpressured = false;
  private pendingFrame: { text: string; written?: () => void } | undefined;

  constructor(private readonly options: TerminalSessionOptions) {
    this.mouse = options.mouse ?? true;
  }

  get size(): TerminalSize {
    const { columns, rows } = this.options.output;
    return { columns: Math.max(1, columns ?? 80), rows: Math.max(1, rows ?? 24) };
  }

  start(): void {
    if (this.state !== 'idle') throw new Error('the terminal session can only start once');
    const { input, output, signal } = this.options;
    if (input.isTTY !== true || output.isTTY !== true) throw new Error('the studio requires an interactive terminal');
    if (signal?.aborted) {
      this.finish({ reason: 'aborted' });
      return;
    }
    if (input.destroyed || input.readableEnded) {
      this.finish({ reason: 'eof' });
      return;
    }
    this.previousRawMode = input.rawMode ?? input.isRaw ?? false;
    this.wasFlowing = input.readableFlowing === true;
    this.state = 'active';
    input.on('error', this.onError).on('end', this.onEof).on('close', this.onEof);
    output.on('error', this.onError).on('close', this.onOutputClose).on('resize', this.onResize);
    signal?.addEventListener('abort', this.onAbort, { once: true });
    try {
      input.setRawMode(true);
      if (!this.isActive()) return;
      this.entered = true;
      this.send(ENTER_SCREEN + (this.mouse ? ENABLE_MOUSE : ''));
      if (!this.isActive()) return;
      input.on('data', this.onData);
      input.resume();
    } catch (error) {
      this.onError(error);
    }
  }

  draw(frame: string, written?: () => void): void {
    if (!this.isActive()) return;
    if (this.backpressured) this.pendingFrame = { text: frame, ...(written === undefined ? {} : { written }) };
    else this.send(ESC + '[H' + ESC + '[J' + frame.replace(/\r?\n/gu, '\r\n'), written);
  }

  close(): void {
    this.finish({ reason: 'closed' });
  }

  private isActive(): boolean {
    return this.state === 'active';
  }

  private send(text: string, written?: () => void): void {
    try {
      const accepted = this.options.output.write(text, (error) => {
        if (!error && this.isActive()) written?.();
      });
      if (!accepted && this.isActive()) {
        this.backpressured = true;
        this.options.output.once('drain', this.onDrain);
      }
    } catch (error) {
      this.onError(error);
    }
  }

  private readonly onDrain = () => {
    this.backpressured = false;
    const frame = this.pendingFrame;
    this.pendingFrame = undefined;
    if (frame !== undefined) this.draw(frame.text, frame.written);
  };

  private readonly onData = (chunk: string | Uint8Array) => {
    clearTimeout(this.escapeTimer);
    this.escapeTimer = undefined;
    for (const event of this.decoder.write(chunk)) this.dispatch(event);
    if (this.isActive() && this.decoder.awaitsEscape) {
      this.escapeTimer = setTimeout(() => {
        this.escapeTimer = undefined;
        const event = this.decoder.flushEscape();
        if (event) this.dispatch(event);
      }, ESCAPE_TIMEOUT_MS);
    }
  };

  private dispatch(event: TerminalEvent): void {
    if (!this.isActive() || (event.type === 'mouse' && !this.mouse)) return;
    try {
      this.options.onInput(event);
    } catch (error) {
      this.onError(error);
    }
  }

  private readonly onResize = () => {
    if (!this.isActive()) return;
    try {
      this.options.onResize?.(this.size);
    } catch (error) {
      this.onError(error);
    }
  };

  private readonly onEof = () => this.finish({ reason: 'eof' });
  private readonly onAbort = () => this.finish({ reason: 'aborted' });
  private readonly onOutputClose = () => this.onError(new Error('terminal output closed'));
  private readonly onError = (error: unknown) => this.finish({ reason: 'error', error: error instanceof Error ? error : new Error(String(error)) });

  private finish(event: TerminalClose): void {
    if (this.state === 'closed') return;
    const wasActive = this.isActive();
    this.state = 'closed';
    if (wasActive) this.restore();
    this.options.onClose?.(event);
  }

  private restore(): void {
    const { input, output, signal } = this.options;
    clearTimeout(this.escapeTimer);
    this.escapeTimer = undefined;
    this.pendingFrame = undefined;
    signal?.removeEventListener('abort', this.onAbort);
    input.off('data', this.onData).off('end', this.onEof).off('close', this.onEof);
    output.off('resize', this.onResize).off('close', this.onOutputClose).off('drain', this.onDrain);

    if (!this.wasFlowing) input.pause();
    try {
      input.setRawMode(this.previousRawMode);
    } catch {
      // An already closed terminal descriptor cannot be restored.
    } finally {
      input.off('error', this.onError);
    }

    if (this.entered && !output.destroyed && !output.writableEnded && !output.errored) {
      try {
        output.write((this.mouse ? DISABLE_MOUSE : '') + LEAVE_SCREEN, () => {
          // Node can emit a write error after invoking the callback.
          setImmediate(() => output.off('error', this.onError));
        });
        return;
      } catch {
        // A broken output can no longer accept terminal controls.
      }
    }
    output.off('error', this.onError);
  }
}
