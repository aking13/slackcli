// Text rendering this build adds on top of upstream (see FORK.md): inline
// thread replies and clip transcripts in a conversation, and file lists.
import { describe, expect, it } from 'bun:test';
import {
  formatConversationHistory,
  formatFileList,
  formatMessage,
  formatSearchFiles,
  getFileIcon,
} from './formatter.ts';
import type { SlackFile, SlackMessage, SlackUser } from '../types/index.ts';

const users = new Map<string, SlackUser>([
  ['U1', { id: 'U1', name: 'alice', real_name: 'Alice' }],
  ['U2', { id: 'U2', name: 'bob', real_name: 'Bob' }],
]);

describe('formatMessage transcript', () => {
  it('prints a clip transcript under the message', () => {
    const output = formatMessage(
      { type: 'message', user: 'U1', text: 'see clip', ts: '1700000000.000100', transcript: 'Hello there world' },
      users,
    );
    expect(output).toContain('Video Transcript');
    expect(output).toContain('Hello there world');
    expect(output.indexOf('see clip')).toBeLessThan(output.indexOf('Hello there world'));
  });

  it('prints no transcript block without one', () => {
    const output = formatMessage({ type: 'message', user: 'U1', text: 'plain', ts: '1700000000.000100' }, users);
    expect(output).not.toContain('Video Transcript');
  });
});

describe('formatConversationHistory with thread replies', () => {
  const messages: SlackMessage[] = [
    {
      type: 'message', user: 'U1', text: 'parent message', ts: '1700000000.000100', reply_count: 2,
      thread_replies: [
        { type: 'message', user: 'U2', text: 'first reply', ts: '1700000001.000100', thread_ts: '1700000000.000100' },
        { type: 'message', user: 'U1', text: 'second reply', ts: '1700000002.000100', thread_ts: '1700000000.000100', transcript: 'spoken words' },
      ],
    },
    { type: 'message', user: 'U2', text: 'no thread here', ts: '1699999999.000100' },
  ];

  it('prints each parent\'s replies under it, in order, when asked', () => {
    const output = formatConversationHistory('C1', messages, users, true);

    expect(output).toContain('2 replies in thread');
    const positions = ['parent message', 'first reply', 'second reply', 'no thread here'].map((text) => output.indexOf(text));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    // A reply's own clip transcript is printed with it.
    expect(output).toContain('spoken words');
  });

  it('says "1 reply" for one', () => {
    const one = [{ ...messages[0], thread_replies: messages[0].thread_replies!.slice(0, 1) }];
    expect(formatConversationHistory('C1', one, users, true)).toContain('1 reply in thread');
  });

  it('leaves replies out by default', () => {
    const output = formatConversationHistory('C1', messages, users);
    expect(output).not.toContain('first reply');
    expect(output).not.toContain('replies in thread');
  });
});

describe('formatFileList', () => {
  const files: SlackFile[] = [
    {
      id: 'F1', name: 'report.pdf', filetype: 'pdf', pretty_type: 'PDF', size: 2048, created: 1700000000, user: 'U1',
      url_private: 'https://files.slack.com/files-pri/T1-F1/report.pdf',
      url_private_download: 'https://files.slack.com/files-pri/T1-F1/download/report.pdf',
    } as SlackFile,
    { id: 'F2', title: 'Untitled clip', user: 'U9' } as SlackFile,
  ];

  it('lists each file with its ID, type, size, uploader and download URL', () => {
    const output = formatFileList(files, users);
    expect(output).toContain('Files (2)');
    expect(output).toContain('report.pdf');
    expect(output).toContain('ID: F1');
    expect(output).toContain('Type: PDF | Size: 2.0 KB');
    expect(output).toContain('By: @Alice');
    expect(output).toContain('https://files.slack.com/files-pri/T1-F1/download/report.pdf');
  });

  it('copes with a file that has no name, size, date or known uploader', () => {
    const output = formatFileList(files, users);
    expect(output).toContain('Untitled clip');
    expect(output).toContain('Type: unknown | Size: unknown size');
    expect(output).toContain('By: @U9 | Unknown date');
  });
});

describe('formatSearchFiles', () => {
  it('lists matches with the query, total and permalink', () => {
    const output = formatSearchFiles('report', [
      { id: 'F1', name: 'q3.pdf', title: 'Q3 report', filetype: 'pdf', size: 1024, user: 'U1', timestamp: 1700000000, permalink: 'https://acme.slack.com/files/U1/F1/q3.pdf' } as SlackFile,
      { id: 'F2' } as SlackFile,
    ], 7);

    expect(output).toContain('File Search Results for "report" (7 total)');
    expect(output).toContain('Q3 report');
    expect(output).toContain('ID: F1 | pdf | 1.0 KB | by U1');
    expect(output).toContain('https://acme.slack.com/files/U1/F1/q3.pdf');
    expect(output).toContain('Untitled');
    expect(output).toContain('ID: F2 | unknown type');
  });
});

describe('getFileIcon', () => {
  it('knows common types and falls back to a paperclip', () => {
    expect(getFileIcon('pdf')).toBe('📄');
    expect(getFileIcon('mp4')).toBe('🎬');
    expect(getFileIcon('weird')).toBe('📎');
    expect(getFileIcon()).toBe('📎');
  });
});
