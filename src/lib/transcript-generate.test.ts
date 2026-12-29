import { describe, expect, it } from 'bun:test';
import { InvalidInputError, NotFoundError } from './cli-errors.ts';
import {
  ensureTranscript,
  fileIdFromMessage,
  parseTranscriptTimeout,
} from './transcript-generate.ts';
import type { SlackFile } from '../types/index.ts';

function clip(status?: string, extra: Partial<SlackFile> = {}): SlackFile {
  return {
    id: 'F0123456789',
    name: 'clip.mp4',
    mimetype: 'video/mp4',
    ...(status ? { transcription: { status } } : {}),
    ...extra,
  } as SlackFile;
}

// A client whose files.info answers walk through `statuses`, repeating the last.
function pollingClient(statuses: string[]) {
  const calls: string[] = [];
  let reads = 0;
  return {
    calls,
    getFileInfo: async (id: string) => {
      calls.push(`files.info ${id}`);
      const status = statuses[Math.min(reads, statuses.length - 1)];
      reads += 1;
      return { file: clip(status, status === 'complete' ? { vtt: 'https://files.slack.com/t.vtt' } : {}) };
    },
    retranscribeFile: async (id: string) => { calls.push(`files.retranscribe ${id}`); return { ok: true }; },
  };
}

// Time that only moves when the code sleeps.
function fakeClock() {
  let nowMs = 1_000_000;
  const sleeps: number[] = [];
  return {
    sleeps,
    now: () => nowMs,
    sleep: async (ms: number) => { sleeps.push(ms); nowMs += ms; },
  };
}

describe('ensureTranscript', () => {
  it('returns a clip whose transcript is complete without any call', async () => {
    const client = pollingClient([]);
    const file = clip('complete', { vtt: 'https://files.slack.com/t.vtt' });

    expect(await ensureTranscript(client, file, { generate: true, timeoutMs: 1000 })).toBe(file);
    expect(client.calls).toEqual([]);
  });

  it('does nothing without generate, whatever the status', async () => {
    const client = pollingClient([]);
    const file = clip('none');

    expect(await ensureTranscript(client, file, { generate: false, timeoutMs: 1000 })).toBe(file);
    expect(client.calls).toEqual([]);
  });

  it('asks Slack once, then polls until the transcript is complete', async () => {
    const client = pollingClient(['processing', 'processing', 'complete']);
    const clock = fakeClock();
    const seen: string[] = [];

    const result = await ensureTranscript(client, clip('none'), {
      generate: true, timeoutMs: 120_000, onStatus: (status) => seen.push(status), ...clock,
    });

    expect(client.calls).toEqual([
      'files.retranscribe F0123456789',
      'files.info F0123456789',
      'files.info F0123456789',
      'files.info F0123456789',
    ]);
    expect(clock.sleeps).toEqual([4000, 4000, 4000]);
    expect(seen).toEqual(['requesting', 'processing', 'processing', 'complete']);
    expect(result.transcription?.status).toBe('complete');
    expect(result.vtt).toBe('https://files.slack.com/t.vtt');
  });

  it('asks for a clip with no transcription field at all, and for one that failed before', async () => {
    for (const status of [undefined, 'failed']) {
      const client = pollingClient(['complete']);
      await ensureTranscript(client, clip(status), { generate: true, timeoutMs: 60_000, ...fakeClock() });
      expect(client.calls[0]).toBe('files.retranscribe F0123456789');
    }
  });

  it.each(['processing', 'queued'])('only waits for a clip whose status is %s', async (status) => {
    const client = pollingClient(['complete']);

    await ensureTranscript(client, clip(status), { generate: true, timeoutMs: 60_000, ...fakeClock() });

    expect(client.calls).toEqual(['files.info F0123456789']);
  });

  it('returns a clip Slack could not transcribe, for the caller to report', async () => {
    const client = pollingClient(['processing', 'failed']);

    const result = await ensureTranscript(client, clip('none'), { generate: true, timeoutMs: 60_000, ...fakeClock() });

    expect(result.transcription?.status).toBe('failed');
    expect(client.calls.filter((call) => call.startsWith('files.info'))).toHaveLength(2);
  });

  it('gives up when the wait runs out, saying the clip is still being transcribed', async () => {
    const client = pollingClient(['processing']);
    const clock = fakeClock();

    const attempt = ensureTranscript(client, clip('none'), { generate: true, timeoutMs: 10_000, ...clock });

    await expect(attempt).rejects.toThrow(NotFoundError);
    await expect(ensureTranscript(pollingClient(['processing']), clip('none'), {
      generate: true, timeoutMs: 10_000, ...fakeClock(),
    })).rejects.toThrow('Slack is still transcribing this clip after 10 seconds (transcription status: processing)');
    // 4 s + 4 s + the 2 s left: it never sleeps past the deadline.
    expect(clock.sleeps).toEqual([4000, 4000, 2000]);
  });

  it('refuses a file that is not a clip before asking Slack', async () => {
    const client = pollingClient([]);
    const pdf = { id: 'F1', name: 'a.pdf', mimetype: 'application/pdf' } as SlackFile;

    await expect(ensureTranscript(client, pdf, { generate: true, timeoutMs: 1000 })).rejects.toThrow(InvalidInputError);
    expect(client.calls).toEqual([]);
  });

  it('refuses a clip Slack does not transcribe in its region before asking', async () => {
    const client = pollingClient([]);
    const file = clip('none', { is_transcription_region_supported: false });

    await expect(ensureTranscript(client, file, { generate: true, timeoutMs: 1000 }))
      .rejects.toThrow('Slack does not offer transcription for it');
    expect(client.calls).toEqual([]);
  });

  it('lets a files.retranscribe failure through', async () => {
    const client = {
      getFileInfo: async () => ({ file: clip('none') }),
      retranscribeFile: async () => { throw new Error('Slack API error: not_allowed'); },
    };
    await expect(ensureTranscript(client, clip('none'), { generate: true, timeoutMs: 1000, ...fakeClock() }))
      .rejects.toThrow('not_allowed');
  });
});

describe('parseTranscriptTimeout', () => {
  it('turns whole seconds into milliseconds', () => {
    expect(parseTranscriptTimeout('120')).toBe(120_000);
    expect(parseTranscriptTimeout('1')).toBe(1000);
  });

  it.each(['0', '-5', '1.5', 'soon', '', '10s'])('refuses %j', (value) => {
    expect(() => parseTranscriptTimeout(value)).toThrow('--timeout must be a whole number of seconds, at least 1');
  });
});

describe('fileIdFromMessage', () => {
  const video = { id: 'FVIDEO', mimetype: 'video/mp4' };

  it('finds a top-level message by its exact ts', async () => {
    const calls: any[] = [];
    const client = {
      getConversationHistory: async (channel: string, options: any) => {
        calls.push({ channel, ...options });
        return { messages: [{ ts: '100.000001', files: [video] }] };
      },
      getConversationReplies: async () => { throw new Error('not expected'); },
    };

    expect(await fileIdFromMessage(client, 'C1', '100.000001')).toBe('FVIDEO');
    expect(calls).toEqual([{ channel: 'C1', latest: '100.000001', oldest: '100.000001', inclusive: true, limit: 1 }]);
  });

  it('pages a thread until it finds the reply', async () => {
    const cursors: Array<string | undefined> = [];
    const client = {
      getConversationHistory: async () => { throw new Error('not expected'); },
      getConversationReplies: async (_channel: string, _ts: string, options: any) => {
        cursors.push(options.cursor);
        return options.cursor
          ? { messages: [{ ts: '100.000003', files: [video] }], has_more: true, response_metadata: { next_cursor: 'c3' } }
          : { messages: [{ ts: '100.000001' }, { ts: '100.000002' }], has_more: true, response_metadata: { next_cursor: 'c2' } };
      },
    };

    expect(await fileIdFromMessage(client, 'C1', '100.000003', '100.000001')).toBe('FVIDEO');
    // Stops at the page that holds the message.
    expect(cursors).toEqual([undefined, 'c2']);
  });

  it('never substitutes another message when the ts is not there', async () => {
    const client = {
      getConversationHistory: async () => ({ messages: [{ ts: '999.000009', files: [video] }] }),
      getConversationReplies: async () => ({ messages: [{ ts: '100.000001', files: [video] }], has_more: false }),
    };

    await expect(fileIdFromMessage(client, 'C1', '100.000001')).rejects.toThrow('Message 100.000001 was not found in C1');
    await expect(fileIdFromMessage(client, 'C1', '100.000002', '100.000001')).rejects.toThrow(NotFoundError);
  });

  it('says so when the message has no file', async () => {
    const client = {
      getConversationHistory: async () => ({ messages: [{ ts: '100.000001' }] }),
      getConversationReplies: async () => ({ messages: [] }),
    };
    await expect(fileIdFromMessage(client, 'C1', '100.000001')).rejects.toThrow('has no attached file');
  });
});
