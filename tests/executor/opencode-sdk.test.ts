import { chmod, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createOpencodeClient } from '@opencode-ai/sdk/v2/client';
import { describe, expect, it } from 'vitest';
import { connectOpenCode, createSdkApi } from '../../src/executor/opencode-api.js';
import { withTempDir } from '../helpers.js';

interface Seen {
  method: string;
  path: string;
  query: Record<string, string>;
  auth: string | null;
  body: unknown;
}

/** The real SDK client, on a fetch that records requests and answers from a table. */
function recordingClient(answers: Record<string, () => Response>) {
  const seen: Seen[] = [];
  const fetch = async (input: Request | string | URL, init?: RequestInit): Promise<Response> => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    const text = request.method === 'GET' ? '' : await request.text();
    seen.push({
      method: request.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      auth: request.headers.get('authorization'),
      body: text === '' ? undefined : (JSON.parse(text) as unknown),
    });
    const answer = answers[`${request.method} ${url.pathname}`];
    return answer ? answer() : new Response('not found', { status: 404 });
  };
  const client = createOpencodeClient({ baseUrl: 'http://127.0.0.1:4096', headers: { authorization: 'Basic dGVzdA==' }, fetch: fetch as typeof globalThis.fetch });
  return { api: createSdkApi(client), seen };
}

const json = (data: unknown) => () => new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });

describe('OpenCode SDK wiring (@opencode-ai/sdk v2 client)', () => {
  it('sends the session, prompt and permission requests the adapter relies on', async () => {
    const { api, seen } = recordingClient({
      'POST /session': json({ id: 'ses_1' }),
      'POST /session/ses_1/prompt_async': () => new Response(null, { status: 204 }),
      'POST /session/ses_1/abort': json(true),
      'GET /session/status': json({ ses_1: { type: 'busy' } }),
      'POST /permission/per_1/reply': json(true),
      'POST /question/que_1/reject': json(true),
    });
    const permission = [{ permission: '*', pattern: '*', action: 'deny' as const }];
    expect(await api.createSession({ directory: '/work', title: 'dw run', permission })).toEqual({ id: 'ses_1' });
    await api.promptAsync({
      sessionID: 'ses_1',
      directory: '/work',
      text: 'hi',
      agent: 'build',
      model: { providerID: 'deepseek', modelID: 'deepseek-flash' },
      format: { type: 'json_schema', schema: { type: 'object' }, retryCount: 4 },
      variant: 'high',
    });
    await api.abort({ sessionID: 'ses_1', directory: '/work' });
    expect(await api.status({ directory: '/work' })).toEqual({ ses_1: { type: 'busy' } });
    await api.rejectPermission({ requestID: 'per_1', sessionID: 'ses_1', directory: '/work', v2: false, message: 'no' });
    await api.rejectQuestion({ requestID: 'que_1', directory: '/work' });

    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual([
      'POST /session',
      'POST /session/ses_1/prompt_async',
      'POST /session/ses_1/abort',
      'GET /session/status',
      'POST /permission/per_1/reply',
      'POST /question/que_1/reject',
    ]);
    expect(seen.every((s) => s.auth === 'Basic dGVzdA==' && s.query['directory'] === '/work')).toBe(true);
    expect(seen[0]?.body).toEqual({ title: 'dw run', permission });
    expect(seen[1]?.body).toEqual({
      parts: [{ type: 'text', text: 'hi' }],
      agent: 'build',
      model: { providerID: 'deepseek', modelID: 'deepseek-flash' },
      format: { type: 'json_schema', schema: { type: 'object' }, retryCount: 4 },
      variant: 'high',
    });
    expect(seen[4]?.body).toEqual({ reply: 'reject', message: 'no' });
  });

  it('throws on an error status instead of returning an error field', async () => {
    const { api } = recordingClient({ 'POST /session': () => new Response(JSON.stringify({ name: 'BadRequest', data: { message: 'bad' } }), { status: 400, headers: { 'content-type': 'application/json' } }) });
    await expect(api.createSession({ directory: '/w', title: 't', permission: [] })).rejects.toThrow('bad');
  });

  it('passes the opaque message pagination cursor through the SDK', async () => {
    const message = { info: { role: 'assistant', id: 'msg_1' }, parts: [] };
    const { api, seen } = recordingClient({
      'GET /session/ses_1/message': () => Response.json([message], { headers: { 'X-Next-Cursor': 'older+cursor=' } }),
    });
    expect(await api.messagePage?.({ sessionID: 'ses_1', directory: '/w', before: 'current+cursor=' }))
      .toEqual({ messages: [message], before: 'older+cursor=' });
    expect(seen[0]?.query).toEqual({ directory: '/w', limit: '1', before: 'current+cursor=' });
  });

  it('passes an abort signal through to the actual SDK request', async () => {
    const controller = new AbortController();
    let fetchStarted!: (signal: AbortSignal) => void;
    const started = new Promise<AbortSignal>((resolve) => { fetchStarted = resolve; });
    const fetch = ((input: Request) => {
      fetchStarted(input.signal);
      return new Promise<Response>((_resolve, reject) => {
        input.signal.addEventListener('abort', () => reject(input.signal.reason), { once: true });
      });
    }) as typeof globalThis.fetch;
    const api = createSdkApi(createOpencodeClient({ baseUrl: 'http://localhost:4096', fetch }));
    const pending = api.status({ directory: '/work' }, controller.signal);
    const delivered = await started;
    const result = expect(pending).rejects.toThrow();
    controller.abort();
    await result;
    expect(delivered.aborted).toBe(true);
  });

  it('returns only approvals owned by the requested sessions on a legacy server', async () => {
    const { api } = recordingClient({
      'GET /permission': json([{id: 'per_1', sessionID: 'ses_1'}, {id: 'per_2', sessionID: 'other'}]),
      'GET /question': json([{id: 'que_1', sessionID: 'ses_1'}, {id: 'que_2', sessionID: 'other'}]),
    });
    expect(await api.pendingRequests?.({ directory: '/work', sessionIDs: ['ses_1'] })).toEqual([
      {id: 'per_1', sessionID: 'ses_1', kind: 'permission', v2: false},
      {id: 'que_1', sessionID: 'ses_1', kind: 'question', v2: false},
    ]);
  });

  it('reads the global event stream', async () => {
    const event = { directory: '/work', payload: { id: 'evt_1', type: 'session.idle', properties: { sessionID: 'ses_1' } } };
    const { api, seen } = recordingClient({
      'GET /global/event': () =>
        new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`)) }), {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        }),
    });
    const controller = new AbortController();
    const received: unknown[] = [];
    for await (const e of api.events(controller.signal)) {
      received.push(e);
      controller.abort();
    }
    expect(received).toEqual([event]);
    expect(seen[0]?.auth).toBe('Basic dGVzdA==');
  });
});

describe('OpenCode server process', () => {
  it('starts `opencode serve` with a password, the extra environment and the config, then stops it', async () => {
    await withTempDir(async (dir) => {
      const out = join(dir, 'seen.json');
      const bin = join(dir, 'fake-opencode.mjs');
      await writeFile(
        bin,
        `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
writeFileSync(process.env.DW_FAKE_OUT, JSON.stringify({ argv: process.argv.slice(2), password: process.env.OPENCODE_SERVER_PASSWORD, config: process.env.OPENCODE_CONFIG_CONTENT, extra: process.env.DW_EXTRA, removed: process.env.DW_REMOVED ?? null }));
console.log('Warning: OPENCODE_SERVER_PASSWORD is not set; server is unsecured.');
console.log('opencode server listening on http://127.0.0.1:65535');
process.on('SIGTERM', () => process.exit(0));
setInterval(() => {}, 1000);
`,
      );
      await chmod(bin, 0o755);
      process.env['DW_REMOVED'] = 'still here';
      try {
        const connection = await connectOpenCode({
          command: bin,
          env: { DW_FAKE_OUT: out, DW_EXTRA: 'x', DW_REMOVED: undefined },
          config: { provider: { anthropic: { options: { baseURL: 'http://127.0.0.1:9999' } } } },
        });
        expect(connection.url).toBe('http://127.0.0.1:65535');
        await connection.close();
      } finally {
        delete process.env['DW_REMOVED'];
      }
      const seen = JSON.parse(await readFile(out, 'utf8')) as Record<string, unknown>;
      expect(seen['argv']).toEqual(['serve', '--hostname=127.0.0.1', '--port=0']);
      expect(typeof seen['password']).toBe('string');
      expect((seen['password'] as string).length).toBeGreaterThan(20);
      expect(JSON.parse(seen['config'] as string)).toEqual({ provider: { anthropic: { options: { baseURL: 'http://127.0.0.1:9999' } } } });
      expect(seen['extra']).toBe('x');
      expect(seen['removed']).toBeNull();
    });
  });

  it('fails with the output of a server that exits', async () => {
    await withTempDir(async (dir) => {
      const bin = join(dir, 'broken-opencode.mjs');
      await writeFile(bin, `#!/usr/bin/env node\nconsole.error('no provider configured');\nprocess.exit(3);\n`);
      await chmod(bin, 0o755);
      await expect(connectOpenCode({ command: bin })).rejects.toThrow(/no provider configured/);
    });
  });

  it('fails clearly when the binary does not exist', async () => {
    await expect(connectOpenCode({ command: '/nonexistent/opencode-dw-test' })).rejects.toThrow(/cannot start/);
  });
});
