import { describe, expect, it } from 'bun:test';
import { readJsonMessage } from '../lib/conversation-read.ts';
import type { SlackMessage } from './index.ts';

describe('SlackMessage', () => {
  it('includes blocks in JSON serialization when present', () => {
    const msg: SlackMessage = {
      type: 'message',
      user: 'U123',
      text: 'Bot App: Please process this request.',
      ts: '1234567890.000100',
      blocks: [
        {
          type: 'context',
          elements: [
            { type: 'mrkdwn', text: '<https://example.com/tickets/12345|Ticket #12345>' },
          ],
        },
      ],
    };

    const output = JSON.stringify({
      ts: msg.ts,
      user: msg.user,
      text: msg.text,
      type: msg.type,
      blocks: msg.blocks,
    });

    const parsed = JSON.parse(output);
    expect(parsed.blocks).toBeDefined();
    expect(parsed.blocks).toHaveLength(1);
    expect(parsed.blocks[0].type).toBe('context');
    expect((parsed.blocks[0] as any).elements[0].text).toBe('<https://example.com/tickets/12345|Ticket #12345>');
  });

  it('omits blocks from JSON output when not present', () => {
    const msg: SlackMessage = {
      type: 'message',
      user: 'U456',
      text: 'Plain message without blocks.',
      ts: '1234567890.000200',
    };

    const output = JSON.stringify({
      ts: msg.ts,
      user: msg.user,
      text: msg.text,
      type: msg.type,
      blocks: msg.blocks,
    });

    const parsed = JSON.parse(output);
    expect(parsed.blocks).toBeUndefined();
  });

  it('preserves nested block structure in serialization', () => {
    const msg: SlackMessage = {
      type: 'message',
      bot_id: 'B001',
      text: 'Bot message',
      ts: '1234567890.000300',
      blocks: [
        {
          type: 'section',
          text: { type: 'mrkdwn', text: '*Header*' },
        },
        {
          type: 'context',
          elements: [
            { type: 'plain_text', text: 'Footer note' },
          ],
        },
      ],
    };

    const parsed = JSON.parse(JSON.stringify({ blocks: msg.blocks }));
    expect(parsed.blocks).toHaveLength(2);
    expect(parsed.blocks[0].type).toBe('section');
    expect(parsed.blocks[1].type).toBe('context');
  });

  it('includes attachments in JSON serialization when present', () => {
    const msg: SlackMessage = {
      type: 'message',
      bot_id: 'B0578EJQBFH',
      text: '',
      ts: '1234567890.000400',
      attachments: [
        {
          title: 'New error: ConfirmDraft OnSched update failed',
          fallback: '<https://app.example.com/items/1552|#1552 New error: ConfirmDraft OnSched update failed>',
          color: '#D00000',
          title_link: 'https://app.example.com/items/1552',
        },
      ],
    };

    const output = JSON.stringify({
      ts: msg.ts,
      bot_id: msg.bot_id,
      text: msg.text,
      type: msg.type,
      attachments: msg.attachments,
    });

    const parsed = JSON.parse(output);
    expect(parsed.attachments).toBeDefined();
    expect(parsed.attachments).toHaveLength(1);
    expect((parsed.attachments[0] as any).title).toBe('New error: ConfirmDraft OnSched update failed');
    expect((parsed.attachments[0] as any).fallback).toContain('#1552');
  });

  it('omits attachments from JSON output when not present', () => {
    const msg: SlackMessage = {
      type: 'message',
      user: 'U789',
      text: 'Plain message without attachments.',
      ts: '1234567890.000500',
    };

    const output = JSON.stringify({
      ts: msg.ts,
      user: msg.user,
      text: msg.text,
      type: msg.type,
      attachments: msg.attachments,
    });

    const parsed = JSON.parse(output);
    expect(parsed.attachments).toBeUndefined();
  });

  it('preserves multiple attachments with nested fields in serialization', () => {
    const msg: SlackMessage = {
      type: 'message',
      bot_id: 'B002',
      text: '',
      ts: '1234567890.000600',
      attachments: [
        {
          title: 'First error',
          fields: [
            { title: 'Environment', value: 'production', short: true },
            { title: 'Occurrences', value: '42', short: true },
          ],
        },
        {
          title: 'Second error',
          fallback: '#1553 Another error',
        },
      ],
    };

    const parsed = JSON.parse(JSON.stringify({ attachments: msg.attachments }));
    expect(parsed.attachments).toHaveLength(2);
    expect((parsed.attachments[0] as any).title).toBe('First error');
    expect((parsed.attachments[0] as any).fields).toHaveLength(2);
    expect((parsed.attachments[1] as any).fallback).toBe('#1553 Another error');
  });

  it('includes files in JSON serialization when present', () => {
    const msg: SlackMessage = {
      type: 'message',
      user: 'U123',
      text: 'Here is the document',
      ts: '1234567890.000400',
      files: [
        {
          id: 'F001',
          name: 'design.pdf',
          title: 'Design Doc',
          mimetype: 'application/pdf',
          filetype: 'pdf',
          size: 1258291,
          url_private: 'https://files.slack.com/files-pri/T0123/design.pdf',
          permalink: 'https://team.slack.com/files/U123/F001/design.pdf',
          mode: 'hosted',
        },
      ],
    };

    const output = JSON.stringify({
      ts: msg.ts,
      user: msg.user,
      text: msg.text,
      files: msg.files,
    });

    const parsed = JSON.parse(output);
    expect(parsed.files).toBeDefined();
    expect(parsed.files).toHaveLength(1);
    expect(parsed.files[0].id).toBe('F001');
    expect(parsed.files[0].name).toBe('design.pdf');
    expect(parsed.files[0].size).toBe(1258291);
    expect(parsed.files[0].mimetype).toBe('application/pdf');
  });

  it('omits files from JSON output when not present', () => {
    const msg: SlackMessage = {
      type: 'message',
      user: 'U456',
      text: 'No files here',
      ts: '1234567890.000500',
    };

    const output = JSON.stringify({
      ts: msg.ts,
      text: msg.text,
      files: msg.files,
    });

    const parsed = JSON.parse(output);
    expect(parsed.files).toBeUndefined();
  });

  describe('conversations read JSON mapping', () => {
    // The mapping `conversations read --json` really uses. This build prints
    // Slack's file objects whole (see FORK.md): agents act on fields such as
    // url_private_download, mp4, preview and transcription.
    function mapMessageToJson(msg: SlackMessage) {
      return readJsonMessage(msg, { channelId: 'C0123456789', users: new Map() }) as {
        files?: SlackMessage['files'];
      } & Record<string, unknown>;
    }

    it('keeps every field of a file in JSON when message has files', () => {
      const file = {
        id: 'F001',
        name: 'report.pdf',
        title: 'Quarterly Report',
        mimetype: 'application/pdf',
        filetype: 'pdf',
        size: 2048000,
        url_private: 'https://files.slack.com/files-pri/T0123/report.pdf',
        url_private_download: 'https://files.slack.com/files-pri/T0123/download/report.pdf',
        permalink: 'https://team.slack.com/files/U123/F001/report.pdf',
        mode: 'hosted',
      };
      const msg: SlackMessage = {
        type: 'message',
        user: 'U123',
        text: 'See attached',
        ts: '1234567890.000600',
        files: [file],
      };

      const mapped = mapMessageToJson(msg);
      expect(mapped.files).toHaveLength(1);
      expect(mapped.files![0]).toEqual(file);
      // The download URL is what "files download" and scripts start from.
      expect(mapped.files![0].url_private_download).toBe(file.url_private_download);
    });

    it('omits files from the printed JSON when message has no files', () => {
      const msg: SlackMessage = {
        type: 'message',
        user: 'U456',
        text: 'No attachments',
        ts: '1234567890.000700',
      };

      const printed = JSON.parse(JSON.stringify(mapMessageToJson(msg)));
      expect('files' in printed).toBe(false);
    });

    it('keeps an empty files array as Slack sent it', () => {
      const msg: SlackMessage = {
        type: 'message',
        user: 'U789',
        text: 'Empty files array',
        ts: '1234567890.000800',
        files: [],
      };

      expect(mapMessageToJson(msg).files).toEqual([]);
    });

    it('maps multiple files correctly', () => {
      const msg: SlackMessage = {
        type: 'message',
        user: 'U123',
        text: 'Multiple files',
        ts: '1234567890.000900',
        files: [
          { id: 'F001', name: 'a.png', mimetype: 'image/png', filetype: 'png', size: 1024 },
          { id: 'F002', name: 'b.txt', mimetype: 'text/plain', filetype: 'text', size: 256 },
        ],
      };

      const mapped = mapMessageToJson(msg);
      expect(mapped.files).toHaveLength(2);
      expect(mapped.files![0].id).toBe('F001');
      expect(mapped.files![1].id).toBe('F002');
    });
  });
});
