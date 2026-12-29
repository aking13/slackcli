// `conversations read` as this build ships it (see FORK.md): newest first, 20
// messages, --since windows, inline thread replies and transcripts, --output.
// In process, with the Slack client stubbed.
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as authLib from '../lib/auth.ts';
import { createConversationsCommand } from './conversations.ts';

const CHANNEL = 'C0123456789';
const USERS: Record<string, any> = {
  U1: { id: 'U1', name: 'alice', real_name: 'Alice', profile: { email: 'alice@example.com' } },
  U2: { id: 'U2', name: 'bob', real_name: 'Bob', profile: {} },
};

// Channel history as Slack returns it: newest first.
const HISTORY = [
  { type: 'message', ts: '1712345680.000300', user: 'U1', text: 'third' },
  {
    type: 'message', ts: '1712345679.000200', user: 'U1', text: 'second', thread_ts: '1712345679.000200', reply_count: 2,
    files: [{
      id: 'F1', name: 'clip.mp4', mimetype: 'video/mp4', mp4: 'https://files.slack.com/files-tmb/T1-F1/clip.mp4',
      url_private_download: 'https://files.slack.com/files-pri/T1-F1/download/clip.mp4',
      transcription: { status: 'complete' }, vtt: 'https://files.slack.com/files-tmb/T1-F1/file.vtt',
    }],
  },
  { type: 'message', ts: '1712345678.000100', user: 'U2', text: 'first' },
];

// A thread as Slack returns it: parent first, then replies in order.
const THREAD = [
  HISTORY[1],
  { type: 'message', ts: '1712345679.000210', user: 'U2', text: 'reply one', thread_ts: '1712345679.000200' },
  { type: 'message', ts: '1712345679.000220', user: 'U1', text: 'reply two', thread_ts: '1712345679.000200' },
];

const VTT = 'WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nHello\n\n00:00:01.000 --> 00:00:02.000\nworld\n';

interface Calls {
  history: any[];
  replies: any[];
  downloads: string[];
}

function stubClient(calls: Calls, overrides: Record<string, unknown> = {}): unknown {
  const methods: Record<string, unknown> = {
    workspaceHost: 'acme',
    workspaceUrl: 'https://acme.slack.com',
    authType: 'browser',
    getConversationHistory: async (channel: string, options: any) => {
      calls.history.push({ channel, ...options });
      return { ok: true, messages: structuredClone(HISTORY), has_more: false };
    },
    getConversationReplies: async (channel: string, ts: string, options: any) => {
      calls.replies.push({ channel, ts, ...options });
      return { ok: true, messages: structuredClone(THREAD), has_more: false };
    },
    getUsersInfo: async (ids: string[]) => ({ ok: true, users: ids.map((id) => USERS[id]).filter(Boolean) }),
    downloadFile: async (url: string) => { calls.downloads.push(url); return VTT; },
    ...overrides,
  };
  return new Proxy({}, {
    get: (_target, prop) => (prop === 'then' ? undefined : methods[prop as string]),
  });
}

describe('conversations read (fork behaviour)', () => {
  let stdout: string;
  let stderr: string;
  let savedExitCode: typeof process.exitCode;
  let calls: Calls;
  let dir: string;

  beforeEach(async () => {
    stdout = '';
    stderr = '';
    calls = { history: [], replies: [], downloads: [] };
    savedExitCode = process.exitCode;
    process.exitCode = 0;
    dir = await mkdtemp(join(tmpdir(), 'slackcli-read-'));
    spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      stdout += chunk.toString();
      return true;
    }) as typeof process.stdout.write);
    spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      stderr += chunk.toString();
      return true;
    }) as typeof process.stderr.write);
    spyOn(console, 'error').mockImplementation((...args: unknown[]) => { stderr += `${args.join(' ')}\n`; });
    spyOn(authLib, 'getAuthenticatedClient').mockResolvedValue(stubClient(calls) as any);
  });

  afterEach(async () => {
    mock.restore();
    process.exitCode = savedExitCode ?? 0;
    await rm(dir, { recursive: true, force: true });
  });

  async function run(args: string[]): Promise<void> {
    await createConversationsCommand().parseAsync(['read', ...args], { from: 'user' });
  }

  async function runJson(args: string[]): Promise<any> {
    await run([...args, '--json']);
    expect({ exitCode: process.exitCode, stderr: process.exitCode ? stderr : '' }).toEqual({ exitCode: 0, stderr: '' });
    return JSON.parse(stdout);
  }

  it('defaults to the newest 20 messages, newest first', async () => {
    const out = await runJson([CHANNEL]);

    expect(calls.history).toEqual([{ channel: CHANNEL, limit: 20, oldest: undefined, latest: undefined, cursor: undefined }]);
    expect(out.messages.map((m: any) => m.text)).toEqual(['third', 'second', 'first']);
    expect(out.message_count).toBe(3);
    expect(out.next_oldest).toBe('1712345680.000300');
    expect(out.has_more).toBe(false);
    expect('since' in out).toBe(false);
  });

  it('prints oldest first with --oldest-first', async () => {
    const out = await runJson([CHANNEL, '--oldest-first']);
    expect(out.messages.map((m: any) => m.text)).toEqual(['first', 'second', 'third']);
  });

  it('adds ts_iso, user_name, permalink and the complete file objects to each message', async () => {
    const out = await runJson([CHANNEL]);
    const second = out.messages[1];

    expect(second.ts_iso).toBe('2024-04-05T19:34:39Z');
    expect(second.user_name).toBe('Alice');
    expect(second.permalink).toBe('https://acme.slack.com/archives/C0123456789/p1712345679000200');
    expect(second.is_thread_parent).toBe(true);
    expect(second.files).toEqual(HISTORY[1].files!);
    expect(second.thread_replies).toBeNull();
    expect(out.users).toEqual([
      { id: 'U1', name: 'alice', real_name: 'Alice', email: 'alice@example.com' },
      { id: 'U2', name: 'bob', real_name: 'Bob' },
    ]);
  });

  it('includes finished clip transcripts by default and skips them with --no-include-transcripts', async () => {
    const out = await runJson([CHANNEL]);
    expect(calls.downloads).toEqual(['https://files.slack.com/files-tmb/T1-F1/file.vtt']);
    expect(out.messages[1].transcript).toBe('Hello world');
    expect('transcript' in out.messages[0]).toBe(false);

    stdout = '';
    calls.downloads.length = 0;
    const without = await runJson([CHANNEL, '--no-include-transcripts']);
    expect(calls.downloads).toEqual([]);
    expect('transcript' in without.messages[1]).toBe(false);
  });

  it('puts replies in thread_replies with --include-threads, and resolves their authors', async () => {
    const out = await runJson([CHANNEL, '--include-threads', '--no-include-transcripts']);

    expect(calls.replies).toEqual([{ channel: CHANNEL, ts: '1712345679.000200', limit: 1000, cursor: undefined }]);
    const parent = out.messages[1];
    expect(parent.thread_replies.map((r: any) => r.text)).toEqual(['reply one', 'reply two']);
    expect(parent.thread_replies[0]).toMatchObject({
      user: 'U2',
      user_name: 'Bob',
      ts_iso: '2024-04-05T19:34:39Z',
      permalink: 'https://acme.slack.com/archives/C0123456789/p1712345679000210?thread_ts=1712345679.000200&cid=C0123456789',
      thread_replies: null,
    });
    // Messages without replies keep thread_replies null and cost no call.
    expect(out.messages[0].thread_replies).toBeNull();
    expect(out.messages[2].thread_replies).toBeNull();
  });

  it('warns and leaves thread_replies null when a thread cannot be fetched', async () => {
    spyOn(authLib, 'getAuthenticatedClient').mockResolvedValue(stubClient(calls, {
      getConversationReplies: async () => { throw new Error('ratelimited'); },
    }) as any);

    await run([CHANNEL, '--include-threads', '--no-include-transcripts', '--json']);

    expect(process.exitCode).toBe(0);
    const out = JSON.parse(stdout);
    expect(out.messages[1].thread_replies).toBeNull();
    expect(out.messages[1].reply_count).toBe(2);
    expect(stderr).toContain('Failed to fetch thread replies for message 1712345679.000200');
  });

  it('reads a thread in order, parent first, and --oldest-first does not reverse it', async () => {
    const out = await runJson([CHANNEL, '--thread-ts', '1712345679.000200', '--limit', '1000', '--no-include-transcripts']);
    expect(calls.replies).toEqual([{ channel: CHANNEL, ts: '1712345679.000200', limit: 1000, oldest: undefined, latest: undefined }]);
    expect(out.messages.map((m: any) => m.text)).toEqual(['second', 'reply one', 'reply two']);

    stdout = '';
    const flipped = await runJson([CHANNEL, '--thread-ts', '1712345679.000200', '--oldest-first', '--no-include-transcripts']);
    expect(flipped.messages.map((m: any) => m.text)).toEqual(['second', 'reply one', 'reply two']);
  });

  it('reads the whole --since window, page by page, when --limit is not given', async () => {
    const pages: Record<string, any> = {
      first: { ok: true, messages: [HISTORY[2]], response_metadata: { next_cursor: 'c2' } },
      c2: { ok: true, messages: [HISTORY[0], HISTORY[1]], response_metadata: { next_cursor: '' } },
    };
    spyOn(authLib, 'getAuthenticatedClient').mockResolvedValue(stubClient(calls, {
      getConversationHistory: async (channel: string, options: any) => {
        calls.history.push({ channel, ...options });
        return structuredClone(pages[options.cursor ?? 'first']);
      },
    }) as any);

    const out = await runJson([CHANNEL, '--since', '2024-04-01', '--no-include-transcripts']);

    expect(calls.history.map((c) => ({ limit: c.limit, oldest: c.oldest, cursor: c.cursor }))).toEqual([
      { limit: 200, oldest: '1711929600.000000', cursor: undefined },
      { limit: 200, oldest: '1711929600.000000', cursor: 'c2' },
    ]);
    expect(out.since).toEqual({ spec: '2024-04-01', oldest_ts: '1711929600.000000' });
    // Joined and still newest first.
    expect(out.messages.map((m: any) => m.text)).toEqual(['third', 'second', 'first']);
    expect(out.has_more).toBe(false);
  });

  it('makes one call of --limit messages when --since comes with an explicit --limit', async () => {
    await runJson([CHANNEL, '--since', '2024-04-01', '--limit', '5', '--no-include-transcripts']);
    expect(calls.history).toHaveLength(1);
    expect(calls.history[0].limit).toBe(5);
    expect(calls.history[0].oldest).toBe('1711929600.000000');
  });

  it.each([
    [['--since', '7d', '--oldest', '1712345678.000100'], '--since and --oldest are mutually exclusive'],
    [['--since', 'yesterday'], 'Unparseable --since value'],
    [['--limit', '0'], '--limit must be a positive integer'],
    [['--limit', 'ten'], '--limit must be a positive integer'],
  ])('refuses %j before any Slack call', async (flags, message) => {
    await run([CHANNEL, ...flags, '--json']);

    expect(process.exitCode).toBe(1);
    expect(stdout).toBe('');
    expect(calls.history).toEqual([]);
    const { error } = JSON.parse(stderr.trim().split('\n').pop()!);
    expect(error.code).toBe('invalid_input');
    expect(error.message).toContain(message);
  });

  it('writes --output to a file, owner-only, with nothing on stdout', async () => {
    const file = join(dir, 'channel.json');
    await run([CHANNEL, '--json', '--include-threads', '--output', file]);

    expect(process.exitCode).toBe(0);
    expect(stdout).toBe('');
    const content = await readFile(file, 'utf-8');
    const out = JSON.parse(content);
    expect(content.endsWith('}\n')).toBe(true);
    expect(out.messages).toHaveLength(3);
    expect(out.messages[1].thread_replies).toHaveLength(2);
    expect(stderr).toContain(`Wrote ${Buffer.byteLength(content)} bytes to ${file}`);
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  it('replaces an existing --output file, and writes the text form without --json', async () => {
    const file = join(dir, 'channel.txt');
    await writeFile(file, 'stale');
    await run([CHANNEL, '--include-threads', '--output', file]);

    expect(process.exitCode).toBe(0);
    expect(stdout).toBe('');
    const content = await readFile(file, 'utf-8');
    expect(content).not.toContain('stale');
    expect(content).toContain('third');
    expect(content).toContain('2 replies in thread');
    expect(content).toContain('reply two');
    expect(content).toContain('Video Transcript');
    // Newest first in text too.
    expect(content.indexOf('third')).toBeLessThan(content.indexOf('first'));
  });

  it('fails with exit 1 when --output cannot be written', async () => {
    await run([CHANNEL, '--json', '--output', join(dir, 'missing-dir', 'channel.json')]);
    expect(process.exitCode).toBe(1);
    expect(stdout).toBe('');
  });

  it('applies --fields to the new message fields', async () => {
    const out = await runJson([CHANNEL, '--fields', 'ts_iso,user_name,permalink']);
    expect(out.messages[0]).toEqual({
      ts_iso: '2024-04-05T19:34:40Z',
      user_name: 'Alice',
      permalink: 'https://acme.slack.com/archives/C0123456789/p1712345680000300',
    });
  });
});

describe('conversations read options', () => {
  const read = createConversationsCommand().commands.find((command) => command.name() === 'read')!;
  const option = (flag: string) => read.options.find((o) => o.long === flag);

  it('defaults --limit to 20', () => {
    expect(option('--limit')?.defaultValue).toBe('20');
  });

  it('exposes the fork flags with their defaults', () => {
    expect(option('--oldest-first')?.defaultValue).toBe(false);
    expect(option('--include-threads')?.defaultValue).toBe(false);
    expect(option('--include-transcripts')?.defaultValue).toBe(true);
    expect(option('--no-include-transcripts')).toBeDefined();
    expect(option('--since')).toBeDefined();
    expect(option('--output')).toBeDefined();
  });
});
