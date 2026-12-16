import { PassThrough, Writable } from 'node:stream';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import { TerminalInputDecoder, TerminalSession, type TerminalEvent, type TerminalInput } from '../src/cli/studio/terminal.js';

const ESC = '\u001b';

class RawInput extends PassThrough implements TerminalInput {
  readonly isTTY = true;
  isRaw = false;
  readonly modes: Array<Parameters<TerminalInput['setRawMode']>[0]> = [];

  setRawMode(mode: Parameters<TerminalInput['setRawMode']>[0]): this {
    this.modes.push(mode);
    this.isRaw = Boolean(mode);
    return this;
  }
}

class TerminalSink extends Writable {
  readonly isTTY = true;
  columns = 80;
  rows = 24;
  readonly writes: string[] = [];
  hold = false;
  release: (() => void) | undefined;

  override _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void): void {
    this.writes.push(chunk.toString('utf8'));
    if (this.hold) this.release = () => done();
    else done();
  }
}

describe('terminal input', () => {
  it('decodes split SGR clicks and wheel reports without reporting release, drag or other buttons', () => {
    const decoder = new TerminalInputDecoder();
    expect(decoder.write(ESC + '[<0;132')).toEqual([]);
    expect(decoder.write(';7M' + ESC + '[<0;132;7m' + ESC + '[<1;132;7M' + ESC + '[<32;133;7M')).toEqual([
      { type: 'mouse', action: 'click', column: 132, row: 7 },
    ]);
    expect(decoder.write(ESC + '[<64;9;1M' + ESC + '[<65;16;5M' + ESC + '[<66;16;5M' + ESC + '[<0;0;4M')).toEqual([
      { type: 'mouse', action: 'wheel-up', column: 9, row: 1 },
      { type: 'mouse', action: 'wheel-down', column: 16, row: 5 },
    ]);
  });

  it('decodes fragmented navigation and UTF-8 while distinguishing a lone Escape', () => {
    const decoder = new TerminalInputDecoder();
    expect(decoder.write(ESC)).toEqual([]);
    expect(decoder.awaitsEscape).toBe(true);
    expect(decoder.write('[')).toEqual([]);
    expect(decoder.awaitsEscape).toBe(false);
    const sequences = 'A' + ESC + 'OB' + ESC + '[C' + ESC + '[D' + ESC + '[Z'
      + ESC + '[7~' + ESC + 'OF' + ESC + '[5~' + ESC + '[6~' + '\t\r\n\u007f\u0003\u0004';
    expect(decoder.write(sequences).map((event) => event.type === 'key' ? event.key : undefined)).toEqual([
      'up', 'down', 'right', 'left', 'shift-tab', 'home', 'end', 'page-up', 'page-down', 'tab', 'enter',
      'backspace', 'ctrl-c', 'ctrl-d',
    ]);
    decoder.write(ESC);
    expect(decoder.flushEscape()).toEqual({ type: 'key', key: 'escape' });
    const smile = Buffer.from('🙂');
    expect(decoder.write(smile.subarray(0, 2))).toEqual([]);
    expect(decoder.write(smile.subarray(2))).toEqual([{ type: 'text', text: '🙂' }]);
  });

  it('emits an entire bracketed paste as one safe text event', () => {
    const decoder = new TerminalInputDecoder();
    expect(decoder.write(ESC + '[2')).toEqual([]);
    expect(decoder.write('00~q\r\n\u0003' + ESC + '[31mé')).toEqual([]);
    expect(decoder.write(ESC + '[0m' + ESC + '[20')).toEqual([]);
    expect(decoder.write('1~\t')).toEqual([
      { type: 'text', text: 'q é', paste: true },
      { type: 'key', key: 'tab' },
    ]);
  });

  it('lets a quit key interrupt an incomplete terminal report', () => {
    const decoder = new TerminalInputDecoder();
    expect(decoder.write(ESC + ']')).toEqual([]);
    expect(decoder.write('partial report\u0003')).toEqual([{ type: 'key', key: 'ctrl-c' }]);
  });
});

describe('terminal session', () => {
  it.each(['eof', 'abort', 'input error', 'output error', 'close'] as const)('restores input and display on %s', async (cause) => {
    const input = new RawInput();
    const output = new TerminalSink();
    const controller = new AbortController();
    const onClose = vi.fn();
    const session = new TerminalSession({ input, output, signal: controller.signal, onInput: vi.fn(), onClose });
    session.start();
    expect(input.isRaw).toBe(true);
    expect(output.writes.join('')).toContain(ESC + '[?1049h');
    if (cause === 'eof') input.end();
    if (cause === 'abort') controller.abort();
    if (cause === 'input error') input.emit('error', new Error('stdin failed'));
    if (cause === 'output error') output.emit('error', new Error('stdout failed'));
    if (cause === 'close') session.close();
    await nextTurn();
    await nextTurn();

    expect(input.modes).toEqual([true, false]);
    expect(input.readableFlowing).toBe(false);
    expect(input.listenerCount('data')).toBe(0);
    expect(output.listenerCount('resize')).toBe(0);
    expect(output.writes.join('')).toContain(ESC + '[?1000l');
    expect(output.writes.join('')).toContain(ESC + '[?1049l' + ESC + '[?25h');
    const reason = cause === 'abort' ? 'aborted' : cause.includes('error') ? 'error' : cause === 'close' ? 'closed' : cause;
    session.close();
    expect(onClose).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reason }));
  });

  it('forwards resize and keyboard input while leaving mouse reporting off when asked', async () => {
    const input = new RawInput();
    const output = new TerminalSink();
    input.isRaw = true;
    const events: TerminalEvent[] = [];
    const resized = vi.fn();
    const session = new TerminalSession({ input, output, mouse: false, onInput: (event) => events.push(event), onResize: resized });
    session.start();
    input.write(ESC + '[<0;1;1M' + 'é' + ESC + '[200~test' + ESC + '[201~');
    output.columns = 104;
    output.rows = 41;
    output.emit('resize');
    await nextTurn();
    session.close();
    expect(input.modes).toEqual([true, true]);
    expect(output.writes.join('')).not.toMatch(/\?100[06][hl]/u);
    expect(resized).toHaveBeenCalledExactlyOnceWith({ columns: 104, rows: 41 });
    expect(events).toEqual([{ type: 'text', text: 'é' }, { type: 'text', text: 'test', paste: true }]);
  });

  it('writes only the latest pending frame when output drains', async () => {
    const input = new RawInput();
    const output = new TerminalSink({ highWaterMark: 1 });
    output.hold = true;
    const session = new TerminalSession({ input, output, onInput: vi.fn() });
    session.start();
    session.draw('old frame');
    session.draw('latest frame');
    expect(output.writes).toHaveLength(1);
    output.hold = false;
    output.release?.();
    await nextTurn();
    session.close();
    expect(output.writes[1]).toContain('latest frame');
    expect(output.writes.join('')).not.toContain('old frame');
  });
});
