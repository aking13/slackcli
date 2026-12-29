import { Command } from 'commander';
import ora, { type Ora } from 'ora';
import { mkdir, open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { getAuthenticatedClient } from '../lib/auth.ts';
import { isAuthPage } from '../lib/canvas-parser.ts';
import { error, formatFileList, formatFileSize, formatPaginationHint, warning, writeJson, writeText } from '../lib/formatter.ts';
import { applyFields, fieldsOption, FIELDS_DESCRIPTION, FIELDS_FLAG } from '../lib/json-fields.ts';
import { resolveIdentifier } from '../lib/name-resolver.ts';
import { resolveOutputDir, resolveOutputPath } from '../lib/output-path.ts';
import { normalizeIdentifier, normalizeTimestamp, workspaceMismatchWarning, workspaceOf } from '../lib/slack-url-parser.ts';
import type { SlackClient } from '../lib/slack-client.ts';
import type { SlackFile, SlackUser } from '../types/index.ts';
import { describeCommand, type CommandHelp } from '../lib/help.ts';
import { confirmWrite } from './usergroups.ts';
import { failCommand } from '../lib/command-errors.ts';
import { CliError, InvalidInputError, NotFoundError } from '../lib/cli-errors.ts';
import { parseTranscriptFormat, parseWebVtt, transcriptText, transcriptUrl } from '../lib/transcript.ts';
import {
  DEFAULT_TRANSCRIPT_TIMEOUT_SECONDS,
  ensureTranscript,
  fileIdFromMessage,
  parseTranscriptTimeout,
} from '../lib/transcript-generate.ts';

// --help content, kept apart from the command chains below (#324).
const HELP = {
  group: {
    summary: 'List, inspect, read and download Slack files',
    description:
      'List the files of a channel, a user or the workspace, show a file\'s metadata, print a textual file or a ' +
      'clip\'s transcript, or download the original bytes of one file or of a channel\'s files. ' +
      'The single-file commands take a file ID (F...) or a Slack file URL. For canvases, "slackcli canvas read" converts to Markdown.',
  },
  list: {
    summary: 'List files by channel, user or type',
    fields: 'each item of files',
    description:
      'List files newest first, one page at a time (Slack files.list): everything you can see, or only the files ' +
      'shared in one channel with --channel, uploaded by one user with --user, or of some types with --types. ' +
      'Use "search files" to find files by name or content.',
    examples: [
      'slackcli files list --channel C0123456789',
      'slackcli files list --channel general --types images,pdfs --limit 50',
      'slackcli files list --user U0123456789 --page 2 --json',
      'slackcli files list --channel C0123456789 --json --fields id,name,filetype,size,url_private_download',
    ],
    json:
      '{ file_count, paging: { count, total, page, pages }, files: [...] } - each file is the complete Slack file ' +
      'object (id, name, title, filetype, size, created, user, url_private_download, ...) plus user_name, the ' +
      'uploader\'s name or null. The URLs are private: treat the output as private.',
    notes: [
      '--channel takes a channel ID, a Slack URL or a channel name; --user takes a user ID, a Slack URL, a @handle or an email.',
      '--types is Slack\'s comma-separated filter: all, spaces, snippets, images, videos, gdocs, zips, pdfs.',
      'Paged: when paging.page < paging.pages, rerun with --page <page + 1>. --limit is the page size (1-1000).',
      'No file prints nothing on stdout, even with --json (exit 0).',
    ],
  },
  info: {
    summary: 'Show metadata for a Slack file',
    fields: 'the file record',
    description:
      'Show a file\'s ID, name, type, size, owner, creation time and permalink, without downloading it. ' +
      'Use "files read" for its content or "files download" for the bytes.',
    examples: [
      'slackcli files info F0123456789',
      'slackcli files info https://acme.slack.com/files/U0123456789/F0123456789/report.pdf --json',
    ],
    json:
      'the complete Slack file object (id, name, title, mimetype, size, user, permalink, ...). ' +
      'It can include url_private and url_private_download: treat it as private.',
    notes: ['<file-id-or-url> takes a file ID (F...) or a Slack file URL.'],
  },
  read: {
    summary: 'Print the content of a textual Slack file',
    fields: 'the file record',
    description:
      'Print a textual file (text/*, JSON, XML, email, ...) to stdout, up to 10 MB. ' +
      'For an email file it prints Slack\'s plain-text extraction unless --raw is given. ' +
      'Binary files are refused: use "files download".',
    examples: [
      'slackcli files read F0123456789',
      'slackcli files read F0123456789 --raw',
      'slackcli files read https://acme.slack.com/files/U0123456789/F0123456789/notes.txt --json',
    ],
    json: '{ id, name, title, mimetype, source, content } - source is plain_text or original.',
    notes: ['<file-id-or-url> takes a file ID (F...) or a Slack file URL.'],
  },
  transcript: {
    summary: 'Print the transcript of an audio or video clip',
    fields: 'each item of cues',
    description:
      'Print the full transcript Slack made of an audio or video clip (files info shows only a preview). ' +
      'A clip Slack has not transcribed yet is sent for transcription and waited for, unless --no-generate is given. ' +
      'By default it prints the text, one cue per line; --format vtt prints Slack\'s WebVTT file unchanged. ' +
      'A clip Slack is still transcribing when the wait ends, could not transcribe, or has no transcript for fails instead of printing nothing.',
    examples: [
      'slackcli files transcript F0123456789',
      'slackcli files transcript F0123456789 --format vtt',
      'slackcli files transcript F0123456789 --no-generate',
      'slackcli files transcript F0123456789 --timeout 300 --json',
      'slackcli files transcript --channel C0123456789 --ts 1712345678.123456',
      'slackcli files transcript --channel C0123456789 --ts 1712345679.000200 --thread-ts 1712345678.123456 --json',
      'slackcli files transcript https://acme.slack.com/files/U0123456789/F0123456789/clip.mp4 --json',
    ],
    json:
      '{ id, name, locale, status, cues: [{ start, end, text }], text } - start and end as written in the WebVTT file, ' +
      'text is the cues\' text joined by newlines.',
    notes: [
      '[file-id-or-url] takes a file ID (F...) or a Slack file URL. Instead of it, --channel with --ts names the ' +
        'message the clip is attached to; a thread reply also needs --thread-ts, its parent\'s timestamp. ' +
        'Only that exact message is used, and of several files on it, the video.',
      '--channel takes a channel ID, a Slack URL or a channel name; --ts and --thread-ts take 1234567890.123456 or p1234567890123456.',
      'Generating asks Slack to transcribe the clip (files.retranscribe, what the "Generate transcript" button does), ' +
        'so the transcript then exists for everyone who can see the clip. It polls every 4 seconds for up to ' +
        '--timeout seconds (default 120); transcription continues in Slack after a timeout, so running the command again picks it up. ' +
        '--no-generate only reads a transcript that already exists and changes nothing in Slack.',
      'The transcript download is capped at 10 MB. --format vtt cannot be combined with --json.',
    ],
  },
  download: {
    summary: 'Download the original bytes of a Slack file',
    description:
      'Stream the original file to --output without converting it. Use it for binary files; ' +
      '"files read" prints textual ones. It never overwrites an existing file.',
    examples: [
      'slackcli files download F0123456789 --output ./report.pdf',
      'slackcli files download https://acme.slack.com/files/U0123456789/F0123456789/report.pdf --output ./report.pdf',
      'slackcli files download F0123456789 --output ~/Downloads/report.pdf --yes',
    ],
    confirms: true,
    notes: [
      'The confirmation applies only when --output resolves outside the current directory ' +
        '(../, an absolute path outside it, or a symlink out); a path inside it downloads with no prompt.',
      '<file-id-or-url> takes a file ID (F...) or a Slack file URL.',
    ],
  },
  downloadAll: {
    summary: 'Download the files shared in a channel',
    description:
      'Download the newest files of a channel into a directory, original bytes, one file each (Slack files.list, ' +
      'then one download per file). It never overwrites: a name already in the directory gets a _1, _2, ... suffix.',
    examples: [
      'slackcli files download-all --channel C0123456789',
      'slackcli files download-all --channel general --types images,pdfs --limit 20 --output ./channel-files',
      'slackcli files download-all --channel C0123456789 --output /tmp/channel-files --yes --json',
    ],
    json:
      '{ channel_id, output_dir, downloaded_count, failed_count, skipped_count, files: [{ id, name, status, path?, bytes?, reason? }] } - ' +
      'status is downloaded, failed or skipped; path and bytes for a downloaded file, reason otherwise.',
    confirms: true,
    notes: [
      '--channel takes a channel ID, a Slack URL or a channel name. --types is Slack\'s comma-separated filter: ' +
        'all, spaces, snippets, images, videos, gdocs, zips, pdfs.',
      '--output defaults to ./downloads and is created when missing. The confirmation applies only when it ' +
        'resolves outside the current directory (../, an absolute path outside it, or a symlink out).',
      '--limit (default 100, 1-1000) is how many of the newest files to take. Deleted files, files stored outside ' +
        'Slack (Google Drive and the like) and files without a download URL are skipped.',
      'Files are written owner-only (0600), under the name Slack has for them with any path separator replaced.',
      'A file that fails to download does not stop the others; the command then exits 1 after its summary.',
      'No file in the channel prints nothing on stdout, even with --json (exit 0).',
    ],
  },
} satisfies Record<string, CommandHelp>;

const MAX_TEXT_FILE_SIZE = 10 * 1024 * 1024;

interface FileContent {
  source: 'plain_text' | 'original';
  content: string;
}

const TEXT_MIME_TYPES = new Set([
  'application/javascript',
  'application/json',
  'application/rtf',
  'application/sql',
  'application/xml',
  'application/x-httpd-php',
  'application/x-sh',
  'message/rfc822',
]);

function warnOnWorkspaceMismatch(client: SlackClient, linkWorkspace: string | undefined): void {
  const message = workspaceMismatchWarning(linkWorkspace, client.workspaceHost);
  if (message) warning(message);
}

function fileFromResponse(response: { file?: SlackFile }): SlackFile {
  if (!response.file) throw new NotFoundError('File not found');
  return response.file;
}

function fileDownloadUrl(file: SlackFile): string {
  const url = file.url_private_download || file.url_private;
  if (!url) throw new Error('No download URL is available for this file');
  return url;
}

export function isTextFile(file: SlackFile): boolean {
  if (file.filetype?.toLowerCase() === 'email') return true;
  const mimeType = file.mimetype?.split(';', 1)[0]?.trim().toLowerCase();
  if (!mimeType) return false;
  return mimeType.startsWith('text/')
    || mimeType.endsWith('+json')
    || mimeType.endsWith('+xml')
    || TEXT_MIME_TYPES.has(mimeType);
}

function isEmailFile(file: SlackFile): boolean {
  return file.filetype?.toLowerCase() === 'email'
    || file.mode?.toLowerCase() === 'email'
    || file.mimetype?.toLowerCase() === 'message/rfc822'
    || file.mimetype?.toLowerCase() === 'application/vnd.slack-email';
}

export function extractedFileContent(
  file: SlackFile,
  raw: boolean,
): FileContent | null {
  if (!raw && isEmailFile(file) && file.plain_text?.trim()) {
    return { source: 'plain_text', content: file.plain_text };
  }
  return null;
}

export async function isAuthenticationResponse(response: Response, file: SlackFile): Promise<boolean> {
  if (/\/(?:signin|ssb\/signin)(?:\/|$)/i.test(response.url)) return true;

  const responseType = response.headers.get('content-type')?.toLowerCase();
  const fileType = file.mimetype?.toLowerCase();
  if (!responseType?.includes('text/html') || fileType === 'text/html') return false;

  const reader = response.clone().body?.getReader();
  if (!reader) return false;
  const chunks: Uint8Array[] = [];
  let bytesRead = 0;
  while (bytesRead < 64 * 1024) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = value.subarray(0, 64 * 1024 - bytesRead);
    chunks.push(chunk);
    bytesRead += chunk.byteLength;
  }
  void reader.cancel().catch(() => {});

  const prefix = new Uint8Array(bytesRead);
  let offset = 0;
  for (const chunk of chunks) {
    prefix.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return isAuthPage(new TextDecoder().decode(prefix));
}

export function formatFileInfo(file: SlackFile): string {
  const title = file.title || file.name || 'Untitled';
  const lines = [`📎 ${title}`, `ID: ${file.id}`];
  if (file.name) lines.push(`Name: ${file.name}`);
  if (file.pretty_type) lines.push(`Type: ${file.pretty_type}`);
  if (file.mimetype) lines.push(`MIME type: ${file.mimetype}`);
  if (file.size !== undefined) lines.push(`Size: ${formatFileSize(file.size)} (${file.size} bytes)`);
  if (file.user) lines.push(`Owner: ${file.user}`);
  const created = file.created ?? file.timestamp;
  if (created !== undefined) lines.push(`Created: ${new Date(created * 1000).toISOString()}`);
  if (file.permalink) lines.push(`Permalink: ${file.permalink}`);
  return lines.join('\n');
}

export async function writeResponseToFile(response: Response, outputPath: string): Promise<number> {
  // Owner-only regardless of the caller's umask: downloads are workspace content (#516).
  const handle = await open(outputPath, 'wx', 0o600);
  let bytesWritten = 0;

  try {
    const reader = response.body?.getReader();
    if (reader) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        let offset = 0;
        while (offset < value.byteLength) {
          const result = await handle.write(value, offset, value.byteLength - offset);
          offset += result.bytesWritten;
        }
        bytesWritten += value.byteLength;
      }
    }
    await handle.close();
    return bytesWritten;
  } catch (err) {
    await handle.close().catch(() => {});
    await rm(outputPath, { force: true });
    throw err;
  }
}

// Containment gate for `files download --output`. A path inside the working
// directory downloads exactly as before; one that escapes it is a filesystem
// write at a caller-chosen location, so it goes through the same confirmation
// convention as every other write command (--yes proceeds, a TTY prompts, a
// non-TTY without --yes refuses). SlackCLI is built to be driven by AI agents,
// where the value of --output can originate in Slack content.
//
// Returns the absolute path to write to, or null when the write was declined.
export async function confirmedOutputPath(
  rawOutput: string,
  assumeYes: boolean,
): Promise<string | null> {
  const target = resolveOutputPath(rawOutput);
  if (!target.outside) return target.resolved;

  // Name the resolved path, not the string that was typed — "../../x" says
  // nothing about where the bytes land. warning() goes to stderr, so this is
  // also safe for a caller parsing stdout.
  const symlinkNote = target.real === target.resolved ? '' : ` (real path: ${target.real})`;
  warning(`--output points outside the current directory: ${target.resolved}${symlinkNote}`);

  if (await confirmWrite(`Write the downloaded file to ${target.resolved}?`, assumeYes)) {
    return target.resolved;
  }
  return null;
}

// The same gate for `files download-all --output <dir>`: a directory inside the
// working directory needs no confirmation, one outside it does.
export async function confirmedOutputDir(
  rawOutput: string,
  assumeYes: boolean,
  json = false,
): Promise<string | null> {
  const target = resolveOutputDir(rawOutput);
  if (!target.outside) return target.resolved;

  const symlinkNote = target.real === target.resolved ? '' : ` (real path: ${target.real})`;
  warning(`--output points outside the current directory: ${target.resolved}${symlinkNote}`);

  if (await confirmWrite(`Write the downloaded files to ${target.resolved}?`, assumeYes, json)) {
    return target.resolved;
  }
  return null;
}

// --limit of a files.list call: a page size Slack accepts.
function parseFileLimit(value: string): number {
  const limit = Number(value);
  if (!/^\d+$/.test(value.trim()) || limit < 1 || limit > 1000) {
    throw new InvalidInputError('--limit must be a number between 1 and 1000');
  }
  return limit;
}

function parsePage(value: string): number {
  const page = Number(value);
  if (!/^\d+$/.test(value.trim()) || page < 1) {
    throw new InvalidInputError('--page must be a positive integer');
  }
  return page;
}

// --channel takes a channel ID, a link or a channel name; only a name is looked up.
async function resolveChannelOption(
  client: SlackClient,
  raw: string | undefined,
  id: string | undefined,
  spinner: Ora,
): Promise<string | undefined> {
  if (raw === undefined || id === undefined) return undefined;
  return resolveIdentifier(client, raw, id, 'channel', '--channel', {
    onProgress: (text) => { spinner.text = text; },
  });
}

/**
 * The name a downloaded file gets on disk. Slack's name for the file, with
 * anything that could leave the output directory or confuse a terminal
 * replaced; a name that is empty or only dots falls back to the file ID.
 */
export function localFileName(file: SlackFile): string {
  const fallback = `${file.id}.${file.filetype || 'bin'}`;
  // Path separators and control characters, on any platform.
  // eslint-disable-next-line no-control-regex
  const cleaned = (file.name || fallback).replace(/[/\\\u0000-\u001f\u007f]/g, '_').trim();
  return /^\.*$/.test(cleaned) ? fallback : cleaned;
}

// `name`, then `name_1`, `name_2`, ... before the extension.
function numberedName(name: string, counter: number): string {
  if (counter === 0) return name;
  const dot = name.lastIndexOf('.');
  return dot > 0 ? `${name.slice(0, dot)}_${counter}${name.slice(dot)}` : `${name}_${counter}`;
}

// Why a listed file cannot be downloaded, or null when it can.
function skipReason(file: SlackFile): string | null {
  if (file.mode === 'tombstone') return 'deleted';
  if (file.is_external || file.mode === 'external') return 'stored outside Slack';
  if (!(file.url_private_download || file.url_private)) return 'no download URL';
  return null;
}

export interface DownloadAllEntry {
  id: string;
  name: string;
  status: 'downloaded' | 'failed' | 'skipped';
  path?: string;
  bytes?: number;
  reason?: string;
}

/**
 * Download each file into `dir`, never overwriting: the file is created
 * exclusively, and a name that exists gets the next numeric suffix. One
 * file's failure is recorded and the rest continue.
 */
export async function downloadFilesTo(
  client: Pick<SlackClient, 'fetchFile'>,
  fileList: SlackFile[],
  dir: string,
  onProgress?: (text: string) => void,
): Promise<DownloadAllEntry[]> {
  const entries: DownloadAllEntry[] = [];

  for (const file of fileList) {
    const name = localFileName(file);
    const reason = skipReason(file);
    if (reason) {
      entries.push({ id: file.id, name, status: 'skipped', reason });
      continue;
    }

    onProgress?.(`Downloading ${name}...`);
    try {
      const response = await client.fetchFile(fileDownloadUrl(file));
      if (await isAuthenticationResponse(response, file)) {
        await response.body?.cancel();
        throw new CliError('auth_failed', 'The downloaded content is a Slack sign-in page. Your token may have expired.');
      }

      // writeResponseToFile() creates the file exclusively before it reads the
      // body, so a taken name fails with the response untouched: try the next.
      let written: { path: string; bytes: number } | undefined;
      for (let counter = 0; !written; counter += 1) {
        const path = join(dir, numberedName(name, counter));
        try {
          written = { path, bytes: await writeResponseToFile(response, path) };
        } catch (err: any) {
          if (err?.code !== 'EEXIST') {
            await response.body?.cancel().catch(() => {});
            throw err;
          }
        }
      }
      entries.push({ id: file.id, name, status: 'downloaded', ...written });
    } catch (err: any) {
      entries.push({ id: file.id, name, status: 'failed', reason: err?.message || String(err) });
    }
  }

  return entries;
}

export function createFilesCommand(): Command {
  const files = describeCommand(new Command('files'), HELP.group);

  describeCommand(files.command('list'), HELP.list)
    .option('--channel <id>', 'Channel ID, URL or name whose files to list')
    .option('--user <id>', 'User ID, URL, @handle or email whose files to list')
    .option('--types <types>', 'File types, comma-separated: all, spaces, snippets, images, videos, gdocs, zips, pdfs')
    .option('--limit <number>', 'Number of files per page', '100')
    .option('--page <number>', 'Page number (1-based)', '1')
    .option('--workspace <id|name>', 'Workspace to use')
    .option('--json', 'Output in JSON format', false)
    .option(FIELDS_FLAG, FIELDS_DESCRIPTION)
    .action(async (options) => {
      const spinner = ora('Fetching files...').start();

      try {
        const fields = fieldsOption(options);
        const limit = parseFileLimit(options.limit);
        const page = parsePage(options.page);
        const channelInput = options.channel ? normalizeIdentifier(options.channel, 'channel', '--channel') : undefined;
        const userInput = options.user ? normalizeIdentifier(options.user, 'user', '--user') : undefined;

        const client = await getAuthenticatedClient(options.workspace);
        warnOnWorkspaceMismatch(client, workspaceOf(options.channel) ?? workspaceOf(options.user));
        const channel = await resolveChannelOption(client, options.channel, channelInput, spinner);
        const user = options.user === undefined || userInput === undefined
          ? undefined
          : await resolveIdentifier(client, options.user, userInput, 'user', '--user', {
            onProgress: (text) => { spinner.text = text; },
          });

        spinner.text = 'Fetching files...';
        const response = await client.listFiles({ channel, user, types: options.types, count: limit, page });
        const fileList: SlackFile[] = response.files || [];

        if (fileList.length === 0) {
          spinner.succeed('No files found');
          return;
        }

        const users = new Map<string, SlackUser>();
        const userIds = [...new Set(fileList.flatMap((file) => (file.user ? [file.user] : [])))];
        if (userIds.length > 0) {
          spinner.text = 'Fetching user information...';
          const usersResponse = await client.getUsersInfo(userIds);
          usersResponse.users?.forEach((found: SlackUser) => { users.set(found.id, found); });
        }

        spinner.succeed(`Found ${fileList.length} files`);

        if (options.json) {
          writeJson(applyFields('files list', {
            file_count: fileList.length,
            paging: response.paging,
            files: fileList.map((file) => ({
              ...file,
              user_name: file.user ? users.get(file.user)?.real_name ?? users.get(file.user)?.name ?? null : null,
            })),
          }, fields));
          return;
        }

        writeText('\n' + formatFileList(fileList, users));
        if (response.paging) {
          const { page: current, pages, total } = response.paging;
          writeText(`  ${total} files in total.`);
          writeText(formatPaginationHint(current, pages));
        }
      } catch (err: any) {
        failCommand(err, { json: options.json, spinner, context: 'Failed to list files' });
      }
    });

  describeCommand(files.command('info'), HELP.info)
    .argument('<file-id-or-url>', 'Slack file ID or URL')
    .option('--workspace <id|name>', 'Workspace to use')
    .option('--json', 'Output in JSON format', false)
    .option(FIELDS_FLAG, FIELDS_DESCRIPTION)
    .action(async (input, options) => {
      const spinner = ora('Fetching file metadata...').start();

      try {
        const fields = fieldsOption(options);
        const fileId = normalizeIdentifier(input, 'file', '<file-id-or-url>');
        const client = await getAuthenticatedClient(options.workspace);
        warnOnWorkspaceMismatch(client, workspaceOf(input));
        const file = fileFromResponse(await client.getFileInfo(fileId));

        spinner.succeed(`File: ${file.title || file.name || file.id}`);
        if (options.json) {
          writeJson(applyFields('files info', file, fields));
          return;
        }
        writeText('\n' + formatFileInfo(file));
      } catch (err: any) {
        failCommand(err, { json: options.json, spinner, context: 'Failed to fetch file metadata' });
      }
    });

  describeCommand(files.command('read'), HELP.read)
    .argument('<file-id-or-url>', 'Slack file ID or URL')
    .option('--raw', 'Read the original file instead of Slack-extracted plain text', false)
    .option('--workspace <id|name>', 'Workspace to use')
    .option('--json', 'Output in JSON format', false)
    .option(FIELDS_FLAG, FIELDS_DESCRIPTION)
    .action(async (input, options) => {
      const spinner = ora('Fetching file...').start();

      try {
        const fields = fieldsOption(options);
        const fileId = normalizeIdentifier(input, 'file', '<file-id-or-url>');
        const client = await getAuthenticatedClient(options.workspace);
        warnOnWorkspaceMismatch(client, workspaceOf(input));
        const file = fileFromResponse(await client.getFileInfo(fileId));

        let result = extractedFileContent(file, options.raw);
        if (!result) {
          if (!isTextFile(file)) {
            throw new InvalidInputError(
              `This file is not textual (${file.mimetype || 'unknown MIME type'}). ` +
              'Use files download instead.',
            );
          }
          spinner.text = 'Downloading file content...';
          const content = await client.downloadFile(fileDownloadUrl(file), MAX_TEXT_FILE_SIZE);
          if (isAuthPage(content)) {
            throw new CliError('auth_failed', 'The downloaded content is a Slack sign-in page. Your token may have expired.');
          }
          result = { source: 'original', content };
        }

        spinner.succeed(`File: ${file.title || file.name || file.id}`);
        if (options.json) {
          writeJson(applyFields('files read', {
            id: file.id,
            name: file.name,
            title: file.title,
            mimetype: file.mimetype,
            source: result.source,
            content: result.content,
          }, fields));
          return;
        }
        process.stdout.write(result.content + (result.content.endsWith('\n') ? '' : '\n'));
      } catch (err: any) {
        failCommand(err, { json: options.json, spinner, context: 'Failed to read file' });
      }
    });

  describeCommand(files.command('transcript'), HELP.transcript)
    .argument('[file-id-or-url]', 'Slack file ID or URL (or use --channel with --ts)')
    .option('--channel <id>', 'Channel ID, URL or name of the message the clip is attached to (with --ts)')
    .option('--ts <timestamp>', 'Timestamp of the message the clip is attached to (with --channel)')
    .option('--thread-ts <timestamp>', 'Parent timestamp, when that message is a thread reply')
    .option('--no-generate', 'Only read an existing transcript; never ask Slack to transcribe')
    .option('--timeout <seconds>', 'How long to wait for Slack to transcribe', DEFAULT_TRANSCRIPT_TIMEOUT_SECONDS)
    .option('--format <format>', 'Output format without --json: text or vtt', 'text')
    .option('--workspace <id|name>', 'Workspace to use')
    .option('--json', 'Output in JSON format', false)
    .option(FIELDS_FLAG, FIELDS_DESCRIPTION)
    .action(async (input: string | undefined, options) => {
      const spinner = ora('Fetching file metadata...').start();

      try {
        const fields = fieldsOption(options);
        const format = parseTranscriptFormat(options.format, options.json);
        const timeoutMs = parseTranscriptTimeout(options.timeout);

        // One way to name the clip: the file itself, or the message it is on.
        const byMessage = options.channel !== undefined || options.ts !== undefined || options.threadTs !== undefined;
        if (input !== undefined && byMessage) {
          throw new InvalidInputError('Give a file ID or URL, or --channel with --ts, not both');
        }
        if (input === undefined && !(options.channel !== undefined && options.ts !== undefined)) {
          throw new InvalidInputError(
            'Give a file ID or URL, or --channel <id> --ts <timestamp> [--thread-ts <timestamp>] for the message the clip is attached to',
          );
        }
        const directId = input === undefined ? undefined : normalizeIdentifier(input, 'file', '<file-id-or-url>');
        const channelInput = options.channel === undefined ? undefined : normalizeIdentifier(options.channel, 'channel', '--channel');
        const ts = options.ts === undefined ? undefined : normalizeTimestamp(options.ts, '--ts');
        const threadTs = options.threadTs === undefined ? undefined : normalizeTimestamp(options.threadTs, '--thread-ts');

        const client = await getAuthenticatedClient(options.workspace);
        warnOnWorkspaceMismatch(client, workspaceOf(input) ?? workspaceOf(options.channel));

        let fileId = directId;
        if (fileId === undefined) {
          const channelId = await resolveChannelOption(client, options.channel, channelInput, spinner);
          spinner.text = 'Finding the message\'s file...';
          fileId = await fileIdFromMessage(client, channelId!, ts!, threadTs);
          spinner.text = 'Fetching file metadata...';
        }

        const found = fileFromResponse(await client.getFileInfo(fileId));
        const file = await ensureTranscript(client, found, {
          generate: options.generate !== false,
          timeoutMs,
          onStatus: (status) => {
            spinner.text = status === 'requesting'
              ? 'Asking Slack to transcribe the clip...'
              : `Waiting for Slack to transcribe the clip (status: ${status})...`;
          },
        });
        const url = transcriptUrl(file);

        spinner.text = 'Downloading transcript...';
        const vtt = await client.downloadFile(url, MAX_TEXT_FILE_SIZE);
        if (isAuthPage(vtt)) {
          throw new CliError('auth_failed', 'The downloaded content is a Slack sign-in page. Your token may have expired.');
        }
        // Parsed for --format vtt too, so only a real WebVTT file is printed.
        const cues = parseWebVtt(vtt);
        const text = transcriptText(cues);

        spinner.succeed(`Transcript: ${file.title || file.name || file.id}`);
        if (options.json) {
          writeJson(applyFields('files transcript', {
            id: file.id,
            name: file.name,
            locale: file.transcription?.locale,
            status: file.transcription?.status,
            cues,
            text,
          }, fields));
          return;
        }
        const output = format === 'vtt' ? vtt : text;
        if (output) process.stdout.write(output + (output.endsWith('\n') ? '' : '\n'));
      } catch (err: any) {
        failCommand(err, { json: options.json, spinner, context: 'Failed to read transcript' });
      }
    });

  describeCommand(files.command('download'), HELP.download)
    .argument('<file-id-or-url>', 'Slack file ID or URL')
    .requiredOption('--output <path>', 'Path for the downloaded file')
    .option('--workspace <id|name>', 'Workspace to use')
    .option(
      '--yes',
      'Skip the confirmation prompt for an output path outside the current directory '
        + '(required when stdin is not a TTY)',
      false,
    )
    .action(async (input, options) => {
      // Gate before the spinner and before any Slack call, matching the other
      // write commands: a declined download makes no API request at all.
      const outputPath = await confirmedOutputPath(options.output, options.yes);
      if (outputPath === null) process.exit(1);

      const spinner = ora('Downloading file...').start();

      try {
        const fileId = normalizeIdentifier(input, 'file', '<file-id-or-url>');
        const client = await getAuthenticatedClient(options.workspace);
        warnOnWorkspaceMismatch(client, workspaceOf(input));
        const file = fileFromResponse(await client.getFileInfo(fileId));
        const response = await client.fetchFile(fileDownloadUrl(file));
        if (await isAuthenticationResponse(response, file)) {
          await response.body?.cancel();
          throw new CliError('auth_failed', 'The downloaded content is a Slack sign-in page. Your token may have expired.');
        }
        const bytesWritten = await writeResponseToFile(response, outputPath);

        spinner.succeed(`Downloaded ${bytesWritten} bytes to ${options.output}`);
      } catch (err: any) {
        spinner.fail('Failed to download file');
        if (err?.code === 'EEXIST') {
          error(`Output file already exists: ${options.output}`);
        } else {
          error(err.message);
        }
        process.exit(1);
      }
    });

  describeCommand(files.command('download-all'), HELP.downloadAll)
    .requiredOption('--channel <id>', 'Channel ID, URL or name whose files to download')
    .option('--output <dir>', 'Directory for the downloaded files', './downloads')
    .option('--types <types>', 'File types, comma-separated: all, spaces, snippets, images, videos, gdocs, zips, pdfs')
    .option('--limit <number>', 'Maximum number of files to download, newest first', '100')
    .option('--workspace <id|name>', 'Workspace to use')
    .option('--json', 'Output the result of each file as JSON', false)
    .option(
      '--yes',
      'Skip the confirmation prompt for an output directory outside the current directory '
        + '(required when stdin is not a TTY)',
      false,
    )
    .action(async (options) => {
      // Gate before the spinner and before any Slack call, as files download does.
      const outputDir = await confirmedOutputDir(options.output, options.yes, options.json);
      if (outputDir === null) {
        process.exitCode = 1;
        return;
      }

      const spinner = ora('Fetching file list...').start();

      try {
        const limit = parseFileLimit(options.limit);
        const channelInput = normalizeIdentifier(options.channel, 'channel', '--channel');
        const client = await getAuthenticatedClient(options.workspace);
        warnOnWorkspaceMismatch(client, workspaceOf(options.channel));
        const channelId = (await resolveChannelOption(client, options.channel, channelInput, spinner))!;

        spinner.text = 'Fetching file list...';
        const response = await client.listFiles({ channel: channelId, types: options.types, count: limit });
        const fileList: SlackFile[] = response.files || [];

        if (fileList.length === 0) {
          spinner.succeed('No files found in this channel');
          return;
        }

        await mkdir(outputDir, { recursive: true });
        const entries = await downloadFilesTo(client, fileList, outputDir, (text) => { spinner.text = text; });
        const count = (status: DownloadAllEntry['status']) => entries.filter((entry) => entry.status === status).length;
        const downloaded = count('downloaded');
        const failed = count('failed');
        const skipped = count('skipped');

        const summary = `Downloaded ${downloaded} of ${fileList.length} files to ${options.output}`;
        if (failed > 0) spinner.warn(summary); else spinner.succeed(summary);

        if (options.json) {
          writeJson({
            channel_id: channelId,
            output_dir: outputDir,
            downloaded_count: downloaded,
            failed_count: failed,
            skipped_count: skipped,
            files: entries,
          });
        } else {
          for (const entry of entries) {
            if (entry.status === 'downloaded') {
              writeText(`  ${entry.path} (${formatFileSize(entry.bytes ?? 0)})`);
            } else {
              warning(`${entry.status === 'failed' ? 'Failed' : 'Skipped'}: ${entry.name} (${entry.reason})`);
            }
          }
        }
        // A partial result is still printed, but the command did not do all it was asked.
        if (failed > 0) process.exitCode = 1;
      } catch (err: any) {
        failCommand(err, { json: options.json, spinner, context: 'Failed to download files' });
      }
    });

  return files;
}
