import { InvalidInputError, NotFoundError } from './cli-errors.ts';
import { pickMessageFile } from './message-file.ts';
import type { SlackFile, SlackMessage } from '../types/index.ts';

// `files transcript` generation. Slack does not transcribe every clip by
// itself: a clip shared in a DM or channel can sit at `transcription.status`
// "none" until someone presses "Generate transcript" in the app. That button
// calls `files.retranscribe`; this module does the same, then polls
// `files.info` until the transcript is complete, has failed, or the wait runs
// out. It also resolves "the clip on this message" to a file ID.

export const DEFAULT_TRANSCRIPT_TIMEOUT_SECONDS = '120';
// How often files.info is read while waiting. An object so a test can shorten it.
export const TRANSCRIPT_TIMING = { pollMs: 4000 };
// A thread is searched at most this many pages of 200 for the message.
const THREAD_SEARCH_PAGES = 25;

export interface TranscriptClient {
  getFileInfo(fileId: string): Promise<{ file?: SlackFile }>;
  retranscribeFile(fileId: string): Promise<unknown>;
}

export interface MessageLookupClient {
  getConversationHistory(channel: string, options: Record<string, unknown>): Promise<any>;
  getConversationReplies(channel: string, ts: string, options: Record<string, unknown>): Promise<any>;
}

export interface EnsureTranscriptOptions {
  /** Ask Slack to transcribe a clip that has no transcript yet. */
  generate: boolean;
  /** How long to wait for Slack to finish, in milliseconds. */
  timeoutMs: number;
  pollMs?: number;
  /** Told the status each time it is read, for a progress line. */
  onStatus?: (status: string) => void;
  // Test seams.
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** Validate `--timeout`: whole seconds, at least 1. Returns milliseconds. */
export function parseTranscriptTimeout(value: string): number {
  const seconds = Number(value);
  if (!/^\d+$/.test(value.trim()) || !Number.isSafeInteger(seconds) || seconds < 1) {
    throw new InvalidInputError('--timeout must be a whole number of seconds, at least 1');
  }
  return seconds * 1000;
}

function statusOf(file: SlackFile): string {
  return file.transcription?.status || 'none';
}

function isMediaFile(file: SlackFile): boolean {
  const mimeType = file.mimetype?.split(';', 1)[0]?.trim().toLowerCase();
  return !!mimeType && (mimeType.startsWith('audio/') || mimeType.startsWith('video/'));
}

/**
 * The file with a finished transcript when it can have one. A file whose
 * transcript is already complete, or that Slack reports as failed after a
 * request made here, is returned as it is; `transcriptUrl()` then decides what
 * to print or which error to raise.
 *
 * With `generate`, a clip without a finished transcript is sent to
 * `files.retranscribe` once and polled until it is complete or failed. Throws
 * when the wait runs out, and before any request when the file is not a clip
 * or Slack does not offer transcription for it.
 */
export async function ensureTranscript(
  client: TranscriptClient,
  file: SlackFile,
  options: EnsureTranscriptOptions,
): Promise<SlackFile> {
  if (!options.generate || statusOf(file) === 'complete') return file;

  if (!isMediaFile(file)) {
    throw new InvalidInputError(
      `This file is not an audio or video clip (${file.mimetype || 'unknown MIME type'}). ` +
      'Only clips have transcripts.',
    );
  }
  if (file.is_transcription_region_supported === false) {
    throw new NotFoundError('This clip has no transcript, and Slack does not offer transcription for it');
  }

  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const pollMs = options.pollMs ?? TRANSCRIPT_TIMING.pollMs;

  // Ask only for a clip with no transcript or a failed one. Anything else
  // ("processing", or a status this code does not know) is work Slack already
  // has in hand: asking again could restart it, so it is only waited for.
  const initial = statusOf(file);
  if (initial === 'none' || initial === 'failed') {
    options.onStatus?.('requesting');
    await client.retranscribeFile(file.id);
  }

  const deadline = now() + options.timeoutMs;
  let current = file;
  while (now() < deadline) {
    await sleep(Math.min(pollMs, Math.max(deadline - now(), 0)));
    current = (await client.getFileInfo(file.id)).file ?? current;
    const status = statusOf(current);
    options.onStatus?.(status);
    if (status === 'complete' || status === 'failed') return current;
  }

  throw new NotFoundError(
    `Slack is still transcribing this clip after ${Math.round(options.timeoutMs / 1000)} seconds ` +
      `(transcription status: ${statusOf(current)})`,
    'Transcription keeps running in Slack: run the command again in a minute, or raise --timeout.',
  );
}

/**
 * The ID of the file attached to one exact message. A thread reply needs its
 * parent's ts as `threadTs`, and the thread is paged until the message is
 * found. It never falls back to a different message: printing another clip's
 * transcript is worse than failing. A message with several files gives its
 * video.
 */
export async function fileIdFromMessage(
  client: MessageLookupClient,
  channelId: string,
  ts: string,
  threadTs?: string,
): Promise<string> {
  let messages: SlackMessage[] = [];
  if (threadTs) {
    let cursor: string | undefined;
    for (let page = 0; page < THREAD_SEARCH_PAGES; page += 1) {
      const response = await client.getConversationReplies(channelId, threadTs, { limit: 200, cursor });
      messages = messages.concat(response.messages ?? []);
      if (messages.some((message) => message.ts === ts)) break;
      cursor = response.has_more ? response.response_metadata?.next_cursor : undefined;
      if (!cursor) break;
    }
  } else {
    const response = await client.getConversationHistory(channelId, { latest: ts, oldest: ts, inclusive: true, limit: 1 });
    messages = response.messages ?? [];
  }

  const picked = pickMessageFile(messages, ts);
  if (picked.status === 'no-message') {
    throw new NotFoundError(
      `Message ${ts} was not found in ${channelId}`,
      threadTs
        ? 'Check --ts and --thread-ts, or pass the file ID instead.'
        : 'For a thread reply, add --thread-ts <parent ts>; or pass the file ID instead.',
    );
  }
  if (picked.status === 'no-file') {
    throw new NotFoundError(`Message ${ts} in ${channelId} has no attached file`);
  }
  return picked.file.id;
}
