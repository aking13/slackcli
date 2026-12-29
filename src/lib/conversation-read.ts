// What `conversations read` adds in this build on top of upstream's single
// page: a whole `--since` window, thread replies and clip transcripts inline,
// and the richer `--json` message shape (see FORK.md).
//
// Everything here works on the messages of one read. The command owns the
// flags, the spinner and the printing.
import { getLogger } from '@logtape/logtape';
import type { SlackClient } from './slack-client.ts';
import type { SlackFile, SlackMessage, SlackUser } from '../types/index.ts';
import { compareTs } from './poll.ts';
import { slackTsToIso } from './since.ts';
import { errorMessageForLog } from './tildify.ts';
import { parseWebVtt } from './transcript.ts';

const logger = getLogger(['slackcli', 'conversations']);

/** `--limit` when the flag is not given: the newest 20 messages. */
export const DEFAULT_READ_LIMIT = '20';

/** Page size used to cover a `--since` window. */
export const WINDOW_PAGE_SIZE = 200;

/** A `--since` window stops here, with `has_more: true`, rather than read without end. */
export const WINDOW_MAX_MESSAGES = 5000;

/** `conversations.replies` returns at most this many messages per call. */
const REPLIES_PAGE_SIZE = 1000;

/** Pages of one thread fetched for `--include-threads` before giving up on the rest. */
const REPLIES_MAX_PAGES = 10;

/** A clip transcript larger than this is skipped, not inlined. */
const MAX_TRANSCRIPT_BYTES = 10 * 1024 * 1024;

type Progress = (text: string) => void;
type Warn = (text: string) => void;

interface HistoryResponse {
  messages?: SlackMessage[];
  has_more?: boolean;
  response_metadata?: { next_cursor?: string };
}

export interface HistoryWindowOptions {
  /** Messages per call; with `paginate`, the page size. */
  limit: number;
  oldest?: string;
  latest?: string;
  /** Follow cursors until the whole range is read (or the cap is reached). */
  paginate?: boolean;
  /** Test seam: defaults to WINDOW_MAX_MESSAGES. */
  maxMessages?: number;
  onProgress?: Progress;
}

/**
 * Read channel history, newest first as Slack returns it. Without `paginate`
 * this is one call. With it, every page of the range is read and joined, so a
 * `--since` window is never silently cut at the page size; `has_more` is then
 * true only when the cap stopped the read early.
 */
export async function fetchHistoryWindow(
  client: Pick<SlackClient, 'getConversationHistory'>,
  channelId: string,
  options: HistoryWindowOptions,
): Promise<{ messages: SlackMessage[]; has_more: boolean }> {
  const { limit, oldest, latest, paginate = false, maxMessages = WINDOW_MAX_MESSAGES, onProgress } = options;
  const messages: SlackMessage[] = [];
  let cursor: string | undefined;
  let hasMore = false;

  do {
    const response: HistoryResponse = await client.getConversationHistory(channelId, { limit, oldest, latest, cursor });
    messages.push(...(response.messages ?? []));
    cursor = response.response_metadata?.next_cursor || undefined;
    hasMore = paginate ? Boolean(cursor) : Boolean(response.has_more);
    if (paginate && cursor) onProgress?.(`Fetching conversation history... (${messages.length} so far)`);
  } while (paginate && cursor && messages.length < maxMessages);

  // One page is newest first already. Several pages are each newest first, but
  // Slack walks a range that has only an `oldest` bound from its old end, so
  // the joined pages are put back in one order here.
  if (paginate) messages.sort(newestFirst);

  return { messages, has_more: hasMore };
}

function newestFirst(a: SlackMessage, b: SlackMessage): number {
  if (!a.ts || !b.ts) return 0;
  return compareTs(b.ts, a.ts);
}

/** A thread's replies in order, without the parent; follows cursors on a long thread. */
async function fetchAllReplies(
  client: Pick<SlackClient, 'getConversationReplies'>,
  channelId: string,
  parentTs: string,
): Promise<SlackMessage[]> {
  const replies: SlackMessage[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < REPLIES_MAX_PAGES; page += 1) {
    const response: HistoryResponse = await client.getConversationReplies(channelId, parentTs, {
      limit: REPLIES_PAGE_SIZE,
      cursor,
    });
    // Slack returns the parent first on the first page only.
    replies.push(...(response.messages ?? []).filter((message) => message.ts !== parentTs));
    cursor = response.has_more ? response.response_metadata?.next_cursor || undefined : undefined;
    if (!cursor) break;
  }
  return replies;
}

export interface ThreadRepliesOptions {
  onProgress?: Progress;
  /** Told about a thread whose replies could not be fetched. */
  onWarning?: Warn;
}

/**
 * `--include-threads`: set `thread_replies` on every message that has replies.
 *
 * A thread whose fetch fails keeps no `thread_replies` (null under --json) and
 * the read goes on: the caller can tell from `reply_count` that replies are
 * missing and fetch that thread again with --thread-ts. Returns the user IDs
 * that appear in the fetched replies.
 */
export async function attachThreadReplies(
  client: Pick<SlackClient, 'getConversationReplies'>,
  channelId: string,
  messages: SlackMessage[],
  options: ThreadRepliesOptions = {},
): Promise<Set<string>> {
  const userIds = new Set<string>();
  const parents = messages.filter((message) => (message.reply_count ?? 0) > 0);
  if (parents.length === 0) return userIds;

  options.onProgress?.(`Fetching replies for ${parents.length} thread(s)...`);
  for (const parent of parents) {
    try {
      const replies = await fetchAllReplies(client, channelId, parent.ts);
      parent.thread_replies = replies;
      for (const reply of replies) {
        if (reply.user) userIds.add(reply.user);
      }
    } catch (error) {
      logger.warn('Could not fetch the replies of thread {ts} in {channel_id}: {error}', {
        ts: parent.ts,
        channel_id: channelId,
        error: errorMessageForLog(error),
      });
      options.onWarning?.(`Failed to fetch thread replies for message ${parent.ts}`);
    }
  }
  return userIds;
}

function hasReadyTranscript(file: SlackFile): file is SlackFile & { vtt: string } {
  return file.transcription?.status === 'complete' && Boolean(file.vtt);
}

/** A WebVTT transcript as one paragraph: every cue line joined by a space. */
export function transcriptParagraph(vtt: string): string {
  return parseWebVtt(vtt)
    .map((cue) => cue.text.replace(/\s*\n\s*/g, ' '))
    .join(' ');
}

export interface TranscriptOptions {
  onProgress?: Progress;
  /** Told about a transcript that could not be downloaded or parsed. */
  onWarning?: Warn;
}

/**
 * `--include-transcripts` (on by default): set `transcript` on every message,
 * and every fetched thread reply, that carries a clip Slack has already
 * transcribed. Clips with no finished transcript are left alone; generating
 * one is `files transcript`'s job. A transcript that fails to download is
 * skipped with a warning.
 */
export async function attachTranscripts(
  client: Pick<SlackClient, 'downloadFile'>,
  messages: SlackMessage[],
  options: TranscriptOptions = {},
): Promise<void> {
  const all = messages.flatMap((message) => [message, ...(message.thread_replies ?? [])]);
  const withClips = all.filter((message) => message.files?.some(hasReadyTranscript));
  if (withClips.length === 0) return;

  options.onProgress?.(`Fetching transcripts for ${withClips.length} message(s)...`);
  for (const message of withClips) {
    const transcripts: string[] = [];
    for (const file of message.files ?? []) {
      if (!hasReadyTranscript(file)) continue;
      try {
        const text = transcriptParagraph(await client.downloadFile(file.vtt, MAX_TRANSCRIPT_BYTES));
        if (text) transcripts.push(text);
      } catch (error) {
        logger.warn('Could not fetch the transcript of file {file_id}: {error}', {
          file_id: file.id,
          error: errorMessageForLog(error),
        });
        options.onWarning?.(`Failed to fetch transcript for file ${file.id}`);
      }
    }
    if (transcripts.length > 0) message.transcript = transcripts.join('\n\n');
  }
}

/**
 * The link Slack itself gives a message, built locally: no API call. Null when
 * the workspace URL is unknown (an app token stores none). A thread reply's
 * link carries its parent, as Slack's does.
 */
export function messagePermalink(
  workspaceUrl: string | undefined,
  channelId: string,
  ts: string | undefined,
  threadTs?: string,
): string | null {
  if (!workspaceUrl || !ts) return null;
  const base = `${workspaceUrl.replace(/\/+$/, '')}/archives/${channelId}/p${ts.replace('.', '')}`;
  return threadTs && threadTs !== ts ? `${base}?thread_ts=${threadTs}&cid=${channelId}` : base;
}

export interface ReadJsonContext {
  channelId: string;
  /** The workspace origin, e.g. https://acme.slack.com; absent for an app token. */
  workspaceUrl?: string;
  users: Map<string, SlackUser>;
}

/**
 * One message as `conversations read --json` prints it. `files` are Slack's
 * own file objects, complete (url_private_download, mp4, preview,
 * transcription, ...), because agents act on those fields. `thread_replies` is
 * null unless --include-threads fetched them; each reply has this same shape.
 */
export function readJsonMessage(message: SlackMessage, context: ReadJsonContext, parentTs?: string): Record<string, unknown> {
  const { channelId, workspaceUrl, users } = context;
  const author = message.user ? users.get(message.user) : undefined;
  const threadTs = parentTs ?? (message.thread_ts !== message.ts ? message.thread_ts : undefined);
  return {
    ts: message.ts,
    ts_iso: slackTsToIso(message.ts),
    thread_ts: message.thread_ts,
    user: message.user,
    user_name: author?.real_name || author?.name || null,
    permalink: messagePermalink(workspaceUrl, channelId, message.ts, threadTs),
    text: message.text,
    type: message.type,
    reply_count: message.reply_count,
    is_thread_parent: (message.reply_count ?? 0) > 0,
    reactions: message.reactions,
    bot_id: message.bot_id,
    blocks: message.blocks,
    attachments: message.attachments,
    files: message.files,
    transcript: message.transcript,
    thread_replies: message.thread_replies?.map((reply) => readJsonMessage(reply, context, message.ts)) ?? null,
  };
}
