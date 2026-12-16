import type { FileHandle } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { INTERVAL_REPLAY, JOURNAL_FORMAT, parseJournal } from '../../src/journal/format.js';
import { LineWriter } from '../../src/journal/writer.js';

const usage = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 };
const content = (prompt: string) => ({ prompt, executor: 'fake', protocolVersion: '1', permissions: { mode: 'write' } });

const header = (generation: number, resumeOf?: { generation: number; entries: number }) => ({
  type: 'generation',
  format: JOURNAL_FORMAT,
  runId: 'wf_x',
  generation,
  workflow: 'test',
  scriptHash: 'h',
  ...(resumeOf ? { resumeOf } : {}),
});
const started = (seq: number, key: string, canWrite = true) => ({
  type: 'started',
  seq,
  callId: `a${seq}`,
  key,
  path: '',
  slot: `a${seq}`,
  contentHash: key,
  occurrence: 0,
  canWrite,
  label: key,
  content: content(key),
});
const result = (seq: number, key: string, value: unknown = `v:${key}`) => ({ type: 'result', seq, key, status: 'ok', value, usage, attempts: 1 });
const jsonl = (...lines: object[]) => lines.map((l) => `${JSON.stringify(l)}\n`).join('');

describe('parseJournal', () => {
  it('reads an empty file as a journal without generations', () => {
    expect(parseJournal('')).toMatchObject({ runId: undefined, generations: [], entries: [], validLength: 0, size: 0 });
  });

  it('lists the calls of a run in start order, unfinished ones without outcome', () => {
    const state = parseJournal(jsonl(header(0), started(0, 'k0'), started(1, 'k1', false), result(1, 'k1'), { type: 'racy', path: 'pipe0[1].s0' }));
    expect(state.runId).toBe('wf_x');
    expect(state.entries.map((e) => [e.key, e.canWrite, e.outcome?.value])).toEqual([
      ['k0', true, undefined],
      ['k1', false, 'v:k1'],
    ]);
    expect(state.racyScopes).toEqual(['pipe0[1].s0']);
    expect(state.generations).toEqual([{ generation: 0, workflow: 'test', scriptHash: 'h', started: 2, reused: 0 }]);
  });

  it('ignores a last line cut by a crash, with or without its newline', () => {
    const complete = jsonl(header(0), started(0, 'k0'), result(0, 'k0'));
    const cut = `${complete}{"type":"started","seq":1,"ke`;
    const state = parseJournal(cut);
    expect(state.entries).toHaveLength(1);
    expect(state.validLength).toBe(Buffer.byteLength(complete));
    expect(state.size).toBe(Buffer.byteLength(cut));
    const garbage = parseJournal(`${cut}\n`);
    expect(garbage.entries).toHaveLength(1);
    expect(garbage.validLength).toBe(Buffer.byteLength(complete));
  });

  it('rejects malformed records, even last, an unknown format and inconsistent lines', () => {
    const bad = (text: string) => expect(() => parseJournal(text)).toThrow(expect.objectContaining({ code: 'JOURNAL_FORMAT' }));
    bad(`${jsonl(header(0))}not json\n${jsonl(started(0, 'k0'))}`);
    bad(`${jsonl(header(0))}not json\n{"type":`);
    bad(jsonl(header(0), { type: 'started' }));
    bad(jsonl({ ...header(0), format: 'dw-journal/2' }, started(0, 'k0')));
    bad(jsonl(started(0, 'k0'), header(0)));
    bad(jsonl(header(0), started(1, 'k0'), result(1, 'k0')));
    bad(jsonl(header(0), result(0, 'k0'), started(0, 'k0')));
    bad(jsonl(header(0), started(0, 'k0'), result(0, 'k0'), result(0, 'k0'), started(1, 'k1')));
    bad(jsonl(header(0), header(2), started(0, 'k0')));
    bad(jsonl(header(0), started(0, 'k0'), result(0, 'k0'), header(1, { generation: 0, entries: 5 }), started(0, 'k1')));
    expect(() => parseJournal(jsonl(header(0)), 'wf_other')).toThrow(/belongs to run "wf_x"/);
  });

  it('folds generations: served and untouched calls carry over, invalidated and removed ones do not, new calls come last', () => {
    const text = jsonl(
      header(0),
      started(0, 'k0'),
      result(0, 'k0'),
      started(1, 'k1', false),
      result(1, 'k1'),
      started(2, 'k2'),
      result(2, 'k2'),
      started(3, 'k3', false),
      result(3, 'k3'),
      started(4, 'k4', false),
      { type: 'end', status: 'aborted', racyScopes: [''] },
      header(1, { generation: 0, entries: 5 }),
      { type: 'hit', rank: 0, key: 'k0', callId: 'a0' },
      { type: 'removed', rank: 1, key: 'k1' },
      { type: 'barrier', rank: 3, key: 'k3', reason: 'changed', slot: 'a3', label: 'k3' },
      started(0, 'k3b'),
      result(0, 'k3b'),
      started(1, 'k4', false),
      result(1, 'k4'),
      { type: 'end', status: 'completed', racyScopes: [] },
    );
    const state = parseJournal(text, 'wf_x');
    // k0 served; k1 removed; k2 never decided but before the barrier; k3 at the
    // barrier; k4 ran again. Then the calls of generation 1 in their start order.
    expect(state.entries.map((e) => [e.key, e.generation, e.seq])).toEqual([
      ['k0', 0, 0],
      ['k2', 0, 2],
      ['k3b', 1, 0],
      ['k4', 1, 1],
    ]);
    expect(state.generations.map((g) => [g.generation, g.status, g.started, g.reused])).toEqual([
      [0, 'aborted', 5, 0],
      [1, 'completed', 2, 1],
    ]);
    expect(state.racyScopes).toEqual(['']);
    // A decision line must point at the call it names.
    expect(() => parseJournal(text.replace('"rank":1,"key":"k1"', '"rank":2,"key":"k1"'))).toThrow(/rank 2/);
  });

  it('preserves old rank references and discards superseded hits under the interval policy', () => {
    const initial = jsonl(header(0), started(0, 'old'), result(0, 'old'));
    const decisions = jsonl(
      { type: 'hit', rank: 0, key: 'old', callId: 'a0' },
      { type: 'barrier', rank: 0, key: 'old', reason: 'changed', slot: 'a1', label: 'write' },
      started(0, 'current'),
      result(0, 'current'),
      { type: 'end', status: 'completed', racyScopes: [] },
    );
    const legacy = `${initial}${jsonl(header(1, { generation: 0, entries: 1 }))}${decisions}`;
    expect(parseJournal(legacy + jsonl(header(2, { generation: 1, entries: 2 }))).entries.map((entry) => entry.key))
      .toEqual(['old', 'current']);
    const current = `${initial}${jsonl({ ...header(1, { generation: 0, entries: 1 }), replayPolicy: INTERVAL_REPLAY })}${decisions}`;
    expect(parseJournal(current + jsonl(header(2, { generation: 1, entries: 1 }))).entries.map((entry) => entry.key))
      .toEqual(['current']);
  });

  it('rejects a context change without an explicit discard', () => {
    const prior = { ...header(0), contextKey: 'workspace-a' };
    const resume = { ...header(1, { generation: 0, entries: 1 }), contextKey: 'workspace-b' };
    expect(() => parseJournal(jsonl(prior, started(0, 'old'), result(0, 'old'), resume))).toThrow(/context changed/);
  });

  it('compares a resume with the context recorded at the end of the previous generation', () => {
    const prior = { ...header(0), contextKey: 'before-commit' };
    const ended = { type: 'end', status: 'completed', racyScopes: [], contextKey: 'after-commit' };
    const resume = (contextKey: string) => ({ ...header(1, { generation: 0, entries: 1 }), contextKey });
    const state = parseJournal(jsonl(prior, started(0, 'old'), result(0, 'old'), ended, resume('after-commit')));
    expect(state.generations[0]).toMatchObject({ contextKey: 'before-commit', endContextKey: 'after-commit' });
    expect(state.entries.map((entry) => entry.key)).toEqual(['old']);
    expect(() => parseJournal(jsonl(prior, started(0, 'old'), result(0, 'old'), ended, resume('before-commit')))).toThrow(/context changed/);
  });
});

/** A FileHandle stand-in that records writes and syncs, and can fail. */
function fakeHandle(options: { failOn?: number; slow?: boolean } = {}) {
  const writes: string[] = [];
  let syncs = 0;
  let closed = false;
  const handle = {
    async appendFile(text: string) {
      if (options.slow) await new Promise((r) => setTimeout(r, 5));
      if (options.failOn !== undefined && writes.length === options.failOn) throw new Error('EIO');
      writes.push(text);
    },
    async sync() {
      syncs++;
    },
    async close() {
      closed = true;
    },
  };
  return { handle: handle as unknown as FileHandle, writes, syncs: () => syncs, closed: () => closed };
}

describe('LineWriter', () => {
  it('appends lines in order and syncs once per batch', async () => {
    const fake = fakeHandle({ slow: true });
    const writer = new LineWriter(fake.handle, 'journal.jsonl', true);
    await Promise.all([writer.append({ n: 1 }), writer.append({ n: 2 }), writer.append({ n: 3 })]);
    expect(fake.writes.join('')).toBe('{"n":1}\n{"n":2}\n{"n":3}\n');
    // The first line goes alone; the two queued during its write go together.
    expect(fake.writes).toHaveLength(2);
    expect(fake.syncs()).toBe(2);
    await writer.close();
    expect(fake.closed()).toBe(true);
    await expect(writer.append({ n: 4 })).rejects.toMatchObject({ code: 'JOURNAL_IO' });
  });

  it('refuses every line after a failed write, so the file never has a hole', async () => {
    const fake = fakeHandle({ failOn: 1 });
    const writer = new LineWriter(fake.handle, 'journal.jsonl', false);
    await writer.append({ n: 1 });
    await expect(writer.append({ n: 2 })).rejects.toMatchObject({ code: 'JOURNAL_IO' });
    await expect(writer.append({ n: 3 })).rejects.toMatchObject({ code: 'JOURNAL_IO' });
    expect(fake.writes).toEqual(['{"n":1}\n']);
    expect(fake.syncs()).toBe(0);
  });

  it('treats a value that cannot be serialized as a failed write', async () => {
    const writer = new LineWriter(fakeHandle().handle, 'journal.jsonl', true);
    const loop: Record<string, unknown> = {};
    loop['self'] = loop;
    await expect(writer.append(loop)).rejects.toMatchObject({ code: 'JOURNAL_IO' });
    await expect(writer.append({ ok: true })).rejects.toMatchObject({ code: 'JOURNAL_IO' });
  });
});
