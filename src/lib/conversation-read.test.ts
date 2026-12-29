import { describe, expect, it } from 'bun:test';
import {
  attachThreadReplies,
  attachTranscripts,
  fetchHistoryWindow,
  messagePermalink,
  readJsonMessage,
  transcriptParagraph,
} from './conversation-read.ts';
import type { SlackMessage, SlackUser } from '../types/index.ts';

function message(ts: string, extra: Partial<SlackMessage> = {}): SlackMessage {
  return { type: 'message', text: `m${ts}`, ts, ...extra };
}

const VTT = 'WEBVTT\n\n00:00:00.000 --> 00:00:01.500\n<v Ada>Hello\nthere\n\n00:00:01.500 --> 00:00:03.000\nworld &amp; all\n';

describe('fetchHistoryWindow', () => {
  it('makes one call and reports Slack\'s has_more when not paginating', async () => {
    const calls: any[] = [];
    const client = {
      getConversationHistory: async (channel: string, options: any) => {
        calls.push({ channel, ...options });
        return { messages: [message('3.0'), message('2.0')], has_more: true, response_metadata: { next_cursor: 'next' } };
      },
    };

    const page = await fetchHistoryWindow(client, 'C1', { limit: 2, oldest: '1.0', latest: '9.0' });

    expect(calls).toEqual([{ channel: 'C1', limit: 2, oldest: '1.0', latest: '9.0', cursor: undefined }]);
    expect(page.messages.map((m) => m.ts)).toEqual(['3.0', '2.0']);
    expect(page.has_more).toBe(true);
  });

  it('follows every cursor of a window and returns it newest first, whatever order the pages came in', async () => {
    // Slack walks an oldest-bounded range from its old end: the first page is
    // the oldest chunk. Each page is newest first inside.
    const pages: Record<string, any> = {
      first: { messages: [message('2.0'), message('1.0')], response_metadata: { next_cursor: 'c2' } },
      c2: { messages: [message('4.0'), message('3.0')], response_metadata: { next_cursor: 'c3' } },
      c3: { messages: [message('5.000002'), message('5.000001')], response_metadata: { next_cursor: '' } },
    };
    const cursors: Array<string | undefined> = [];
    const progress: string[] = [];
    const client = {
      getConversationHistory: async (_channel: string, options: any) => {
        cursors.push(options.cursor);
        return pages[options.cursor ?? 'first'];
      },
    };

    const page = await fetchHistoryWindow(client, 'C1', {
      limit: 200,
      oldest: '0.5',
      paginate: true,
      onProgress: (text) => progress.push(text),
    });

    expect(cursors).toEqual([undefined, 'c2', 'c3']);
    expect(page.messages.map((m) => m.ts)).toEqual(['5.000002', '5.000001', '4.0', '3.0', '2.0', '1.0']);
    expect(page.has_more).toBe(false);
    expect(progress).toEqual([
      'Fetching conversation history... (2 so far)',
      'Fetching conversation history... (4 so far)',
    ]);
  });

  it('stops at the cap and says more remain', async () => {
    let calls = 0;
    const client = {
      getConversationHistory: async () => {
        calls += 1;
        return { messages: [message(`${10 - calls}.0`), message(`${10 - calls}.5`)], response_metadata: { next_cursor: 'more' } };
      },
    };

    const page = await fetchHistoryWindow(client, 'C1', { limit: 2, paginate: true, maxMessages: 4 });

    expect(calls).toBe(2);
    expect(page.messages).toHaveLength(4);
    expect(page.has_more).toBe(true);
  });

  it('returns an empty window without failing', async () => {
    const client = { getConversationHistory: async () => ({ ok: true }) };
    expect(await fetchHistoryWindow(client, 'C1', { limit: 20, paginate: true })).toEqual({ messages: [], has_more: false });
  });
});

describe('attachThreadReplies', () => {
  it('sets thread_replies, without the parent, on every message that has replies', async () => {
    const calls: any[] = [];
    const client = {
      getConversationReplies: async (channel: string, ts: string, options: any) => {
        calls.push({ channel, ts, ...options });
        return {
          messages: [message(ts), message('10.1', { user: 'U2', thread_ts: ts }), message('10.2', { user: 'U3', thread_ts: ts })],
          has_more: false,
        };
      },
    };
    const messages = [message('20.0'), message('10.0', { reply_count: 2, user: 'U1' })];

    const authors = await attachThreadReplies(client, 'C1', messages);

    expect(calls).toEqual([{ channel: 'C1', ts: '10.0', limit: 1000, cursor: undefined }]);
    expect(messages[0].thread_replies).toBeUndefined();
    expect(messages[1].thread_replies?.map((m) => m.ts)).toEqual(['10.1', '10.2']);
    expect([...authors].sort()).toEqual(['U2', 'U3']);
  });

  it('follows the cursor of a long thread', async () => {
    const client = {
      getConversationReplies: async (_channel: string, ts: string, options: any) => (options.cursor
        ? { messages: [message('10.3', { thread_ts: ts })], has_more: false }
        : {
          messages: [message(ts), message('10.1', { thread_ts: ts }), message('10.2', { thread_ts: ts })],
          has_more: true,
          response_metadata: { next_cursor: 'page2' },
        }),
    };
    const messages = [message('10.0', { reply_count: 3 })];

    await attachThreadReplies(client, 'C1', messages);

    expect(messages[0].thread_replies?.map((m) => m.ts)).toEqual(['10.1', '10.2', '10.3']);
  });

  it('keeps going when one thread fails, warns, and leaves that parent without thread_replies', async () => {
    const warnings: string[] = [];
    const client = {
      getConversationReplies: async (_channel: string, ts: string) => {
        if (ts === '10.0') throw new Error('ratelimited');
        return { messages: [message(ts), message('30.1', { thread_ts: ts })], has_more: false };
      },
    };
    const messages = [message('30.0', { reply_count: 1 }), message('10.0', { reply_count: 4 })];

    await attachThreadReplies(client, 'C1', messages, { onWarning: (text) => warnings.push(text) });

    expect(messages[0].thread_replies).toHaveLength(1);
    expect(messages[1].thread_replies).toBeUndefined();
    // reply_count still tells the caller replies are missing.
    expect(messages[1].reply_count).toBe(4);
    expect(warnings).toEqual(['Failed to fetch thread replies for message 10.0']);
  });

  it('makes no call when nothing has replies', async () => {
    let calls = 0;
    const client = { getConversationReplies: async () => { calls += 1; return {}; } };
    const authors = await attachThreadReplies(client, 'C1', [message('1.0'), message('2.0', { reply_count: 0 })]);
    expect(calls).toBe(0);
    expect(authors.size).toBe(0);
  });
});

describe('attachTranscripts', () => {
  const clip = (id: string, status: string, vtt?: string) => ({ id, mimetype: 'video/mp4', transcription: { status }, vtt });

  it('adds the transcript of finished clips to messages and to thread replies', async () => {
    const urls: string[] = [];
    const client = { downloadFile: async (url: string) => { urls.push(url); return VTT; } };
    const reply = message('10.1', { files: [clip('F2', 'complete', 'https://files.slack.com/b.vtt')] });
    const messages = [
      message('10.0', { files: [clip('F1', 'complete', 'https://files.slack.com/a.vtt')], thread_replies: [reply] }),
      message('9.0', { files: [clip('F3', 'none')] }),
      message('8.0', { files: [clip('F4', 'processing', 'https://files.slack.com/d.vtt')] }),
      message('7.0'),
    ];

    await attachTranscripts(client, messages);

    expect(urls).toEqual(['https://files.slack.com/a.vtt', 'https://files.slack.com/b.vtt']);
    expect(messages[0].transcript).toBe('Hello there world & all');
    expect(reply.transcript).toBe('Hello there world & all');
    expect(messages[1].transcript).toBeUndefined();
    expect(messages[2].transcript).toBeUndefined();
  });

  it('joins the transcripts of several clips on one message with a blank line', async () => {
    const client = { downloadFile: async () => VTT };
    const messages = [message('10.0', {
      files: [clip('F1', 'complete', 'https://files.slack.com/a.vtt'), clip('F2', 'complete', 'https://files.slack.com/b.vtt')],
    })];

    await attachTranscripts(client, messages);

    expect(messages[0].transcript).toBe('Hello there world & all\n\nHello there world & all');
  });

  it('skips a transcript that fails to download or is not WebVTT, with a warning', async () => {
    const warnings: string[] = [];
    const client = {
      downloadFile: async (url: string) => {
        if (url.endsWith('a.vtt')) throw new Error('Download failed: HTTP 403');
        return '<html>Sign in</html>';
      },
    };
    const messages = [
      message('10.0', { files: [clip('F1', 'complete', 'https://files.slack.com/a.vtt')] }),
      message('9.0', { files: [clip('F2', 'complete', 'https://files.slack.com/b.vtt')] }),
    ];

    await attachTranscripts(client, messages, { onWarning: (text) => warnings.push(text) });

    expect(messages[0].transcript).toBeUndefined();
    expect(messages[1].transcript).toBeUndefined();
    expect(warnings).toEqual(['Failed to fetch transcript for file F1', 'Failed to fetch transcript for file F2']);
  });

  it('downloads nothing when no clip has a finished transcript', async () => {
    let calls = 0;
    const client = { downloadFile: async () => { calls += 1; return VTT; } };
    await attachTranscripts(client, [message('1.0'), message('2.0', { files: [{ id: 'F1', mimetype: 'image/png' }] })]);
    expect(calls).toBe(0);
  });
});

describe('transcriptParagraph', () => {
  it('joins every cue line with a space and drops markup', () => {
    expect(transcriptParagraph(VTT)).toBe('Hello there world & all');
  });

  it('throws on content that is not WebVTT', () => {
    expect(() => transcriptParagraph('nope')).toThrow(/not a WebVTT file/);
  });
});

describe('messagePermalink', () => {
  it('builds a top-level message link', () => {
    expect(messagePermalink('https://acme.slack.com', 'C0123456789', '1712345678.123456'))
      .toBe('https://acme.slack.com/archives/C0123456789/p1712345678123456');
  });

  it('adds the parent to a thread reply\'s link', () => {
    expect(messagePermalink('https://acme.slack.com/', 'C0123456789', '1712345679.000200', '1712345678.123456'))
      .toBe('https://acme.slack.com/archives/C0123456789/p1712345679000200?thread_ts=1712345678.123456&cid=C0123456789');
  });

  it('treats a parent whose thread_ts is its own ts as top-level', () => {
    expect(messagePermalink('https://acme.slack.com', 'C1', '10.000001', '10.000001'))
      .toBe('https://acme.slack.com/archives/C1/p10000001');
  });

  it('is null without a workspace URL (app token) or without a ts', () => {
    expect(messagePermalink(undefined, 'C1', '10.000001')).toBeNull();
    expect(messagePermalink('https://acme.slack.com', 'C1', undefined)).toBeNull();
  });
});

describe('readJsonMessage', () => {
  const users = new Map<string, SlackUser>([
    ['U1', { id: 'U1', name: 'alice', real_name: 'Alice Example' } as SlackUser],
    ['U2', { id: 'U2', name: 'bob' } as SlackUser],
  ]);
  const context = { channelId: 'C0123456789', workspaceUrl: 'https://acme.slack.com', users };

  it('prints the documented fields in order, with raw files and nested replies', () => {
    const file = { id: 'F1', name: 'clip.mp4', mp4: 'https://files.slack.com/clip.mp4', url_private_download: 'https://files.slack.com/dl', transcription: { status: 'complete' } };
    const parent = message('1712345678.000100', {
      user: 'U1',
      thread_ts: '1712345678.000100',
      reply_count: 1,
      files: [file],
      transcript: 'hello',
      thread_replies: [message('1712345679.000200', { user: 'U2', thread_ts: '1712345678.000100' })],
    });

    const json = readJsonMessage(parent, context);

    expect(Object.keys(json)).toEqual([
      'ts', 'ts_iso', 'thread_ts', 'user', 'user_name', 'permalink', 'text', 'type', 'reply_count',
      'is_thread_parent', 'reactions', 'bot_id', 'blocks', 'attachments', 'files', 'transcript', 'thread_replies',
    ]);
    expect(json.ts_iso).toBe('2024-04-05T19:34:38Z');
    expect(json.user_name).toBe('Alice Example');
    expect(json.permalink).toBe('https://acme.slack.com/archives/C0123456789/p1712345678000100');
    expect(json.is_thread_parent).toBe(true);
    expect(json.files).toEqual([file]);
    expect(json.transcript).toBe('hello');

    const [reply] = json.thread_replies as Array<Record<string, unknown>>;
    expect(reply.user_name).toBe('bob');
    expect(reply.is_thread_parent).toBe(false);
    expect(reply.thread_replies).toBeNull();
    expect(reply.permalink).toBe(
      'https://acme.slack.com/archives/C0123456789/p1712345679000200?thread_ts=1712345678.000100&cid=C0123456789',
    );
  });

  it('links a reply read on its own through its thread_ts', () => {
    const json = readJsonMessage(message('1712345679.000200', { thread_ts: '1712345678.000100' }), context);
    expect(json.permalink).toBe(
      'https://acme.slack.com/archives/C0123456789/p1712345679000200?thread_ts=1712345678.000100&cid=C0123456789',
    );
  });

  it('uses null for what it cannot know: author name, permalink, replies', () => {
    const json = readJsonMessage(message('10.000001', { user: 'U404' }), { channelId: 'C1', users });
    expect(json.user_name).toBeNull();
    expect(json.permalink).toBeNull();
    expect(json.thread_replies).toBeNull();
    // A bot message has no user at all.
    expect(readJsonMessage(message('10.000002', { bot_id: 'B1' }), context).user_name).toBeNull();
  });
});
