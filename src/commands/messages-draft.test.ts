// `messages draft` as this build ships it (see FORK.md): literal text unless
// --mrkdwn, repeatable --file attachments uploaded unshared, and a readable
// error for Slack's one-draft-per-thread rule. In process, client stubbed.
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as authLib from '../lib/auth.ts';
import { UnsupportedAuthTypeError } from '../lib/cli-errors.ts';
import { DRAFT_CREATE_AUTH_MESSAGE } from '../lib/slack-client.ts';
import { createMessagesCommand, DRAFT_EXISTS_ERROR } from './messages.ts';

type Call = { method: string; args: unknown[] };

function slackError(code: string): Error {
  return Object.assign(new Error(`Slack API error: ${code}`), { slackData: { ok: false, error: code } });
}

function recordingClient(answers: Record<string, (...args: any[]) => unknown> = {}) {
  const calls: Call[] = [];
  const defaults: Record<string, (...args: any[]) => unknown> = {
    createDraft: () => ({ ok: true, draft: { id: 'Dr0000000001' } }),
    uploadFilesExternal: (_channel: unknown, paths: string[]) => ({
      ok: true,
      files: paths.map((_path, index) => ({ id: `F000000000${index + 1}` })),
    }),
    openConversation: () => ({ ok: true, channel: { id: 'D0000000001' } }),
    getConversationInfo: () => ({ ok: true, channel: { id: 'C0123456789', name: 'general' } }),
    requireBrowserAuth: () => undefined,
  };
  const client = new Proxy({}, {
    get: (_target, prop) => {
      if (prop === 'then') return undefined;
      if (prop === 'workspaceHost') return 'acme';
      if (prop === 'workspaceIdentity') return { name: 'Acme', id: 'T0123456789', profile: 'T0123456789' };
      const name = String(prop);
      const answer = answers[name] ?? defaults[name];
      // requireBrowserAuth is synchronous on the real client: it throws, never rejects.
      if (name === 'requireBrowserAuth') {
        return (...args: unknown[]) => { calls.push({ method: name, args }); return answer(...args); };
      }
      return async (...args: unknown[]) => {
        calls.push({ method: name, args });
        return answer ? answer(...args) : { ok: true };
      };
    },
  });
  return { client, calls, of: (method: string) => calls.filter((call) => call.method === method) };
}

describe('messages draft (fork behaviour)', () => {
  let stdout: string;
  let stderr: string;
  let savedExitCode: typeof process.exitCode;
  let dir: string;
  let chart: string;
  let data: string;
  let getClient: ReturnType<typeof spyOn>;

  beforeEach(async () => {
    stdout = '';
    stderr = '';
    savedExitCode = process.exitCode;
    process.exitCode = 0;
    dir = await mkdtemp(join(tmpdir(), 'slackcli-draft-'));
    chart = join(dir, 'chart.png');
    data = join(dir, 'data.csv');
    await writeFile(chart, 'png-bytes');
    await writeFile(data, 'a,b\n1,2\n');
    spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      stdout += chunk.toString();
      return true;
    }) as typeof process.stdout.write);
    spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      stderr += chunk.toString();
      return true;
    }) as typeof process.stderr.write);
    spyOn(console, 'error').mockImplementation((...args: unknown[]) => { stderr += `${args.join(' ')}\n`; });
  });

  afterEach(async () => {
    mock.restore();
    process.exitCode = savedExitCode ?? 0;
    await rm(dir, { recursive: true, force: true });
  });

  function use(stub: ReturnType<typeof recordingClient>) {
    getClient = spyOn(authLib, 'getAuthenticatedClient').mockResolvedValue(stub.client as any);
    return stub;
  }

  async function run(args: string[]): Promise<void> {
    await createMessagesCommand().parseAsync(['draft', ...args], { from: 'user' });
  }

  function lastJsonError(): any {
    return JSON.parse(stderr.trim().split('\n').pop()!).error;
  }

  it('keeps the text literal by default', async () => {
    const stub = use(recordingClient());
    await run(['--recipient-id', 'C0123456789', '--message', '*not bold* and snake_case_name', '--json']);

    expect(process.exitCode).toBe(0);
    expect(stub.of('createDraft')[0].args).toEqual([
      'C0123456789',
      '*not bold* and snake_case_name',
      { thread_ts: undefined, file_ids: undefined, literal: true },
    ]);
    expect(stub.of('uploadFilesExternal')).toEqual([]);
    expect(JSON.parse(stdout)).toEqual({ channel_id: 'C0123456789', draft_id: 'Dr0000000001' });
  });

  it('parses mrkdwn only with --mrkdwn', async () => {
    const stub = use(recordingClient());
    await run(['--recipient-id', 'C0123456789', '--message', '*bold*', '--mrkdwn', '--json']);
    expect(stub.of('createDraft')[0].args[2]).toMatchObject({ literal: false });
  });

  it('drafts a thread reply and reports thread_ts', async () => {
    const stub = use(recordingClient());
    await run(['--recipient-id', 'D0123456789', '--thread-ts', '1712345678.123456', '--message', 'ok', '--json']);

    expect(stub.of('createDraft')[0].args[2]).toMatchObject({ thread_ts: '1712345678.123456' });
    expect(JSON.parse(stdout)).toEqual({
      channel_id: 'D0123456789',
      draft_id: 'Dr0000000001',
      thread_ts: '1712345678.123456',
    });
  });

  it('uploads every --file unshared, then attaches the file IDs to the draft', async () => {
    const stub = use(recordingClient());
    await run(['--recipient-id', 'C0123456789', '--message', 'Chart attached', '--file', chart, '--file', data, '--json']);

    expect(process.exitCode).toBe(0);
    // No channel: the upload is completed without sharing the files anywhere.
    expect(stub.of('uploadFilesExternal')[0].args).toEqual([undefined, [chart, data]]);
    expect(stub.of('createDraft')[0].args[2]).toMatchObject({ file_ids: ['F0000000001', 'F0000000002'] });
    // Auth is checked before the upload, and the upload happens before the draft.
    const order = stub.calls.map((call) => call.method).filter((m) => ['requireBrowserAuth', 'uploadFilesExternal', 'createDraft'].includes(m));
    expect(order).toEqual(['requireBrowserAuth', 'uploadFilesExternal', 'createDraft']);
    expect(JSON.parse(stdout)).toEqual({
      channel_id: 'C0123456789',
      draft_id: 'Dr0000000001',
      file_ids: ['F0000000001', 'F0000000002'],
    });
  });

  it('prints the draft ID in text mode', async () => {
    use(recordingClient());
    await run(['--recipient-id', 'C0123456789', '--message', 'hi', '--file', chart]);
    expect(process.exitCode).toBe(0);
    expect(stdout).toContain('Draft ID: Dr0000000001');
  });

  it('refuses a missing file before any Slack call', async () => {
    const stub = use(recordingClient());
    await run(['--recipient-id', 'C0123456789', '--message', 'hi', '--file', join(dir, 'nope.png'), '--json']);

    expect(process.exitCode).toBe(1);
    expect(getClient).not.toHaveBeenCalled();
    expect(stub.calls).toEqual([]);
    expect(lastJsonError()).toMatchObject({ code: 'invalid_input' });
    expect(lastJsonError().message).toContain('File not found');
  });

  it('refuses an empty file before any Slack call', async () => {
    const empty = join(dir, 'empty.txt');
    await writeFile(empty, '');
    const stub = use(recordingClient());
    await run(['--recipient-id', 'C0123456789', '--message', 'hi', '--file', empty, '--json']);

    expect(process.exitCode).toBe(1);
    expect(stub.calls).toEqual([]);
    expect(lastJsonError().message).toContain('Cannot upload empty file');
  });

  it('refuses an app token before uploading anything', async () => {
    const stub = use(recordingClient({
      requireBrowserAuth: (message: string) => { throw new UnsupportedAuthTypeError(message); },
    }));
    await run(['--recipient-id', 'C0123456789', '--message', 'hi', '--file', chart, '--json']);

    expect(process.exitCode).toBe(1);
    expect(stub.of('uploadFilesExternal')).toEqual([]);
    expect(stub.of('createDraft')).toEqual([]);
    expect(lastJsonError()).toMatchObject({ code: 'unsupported_auth_type', message: DRAFT_CREATE_AUTH_MESSAGE });
  });

  it('explains Slack\'s one-draft-per-thread refusal under --json', async () => {
    use(recordingClient({ createDraft: () => { throw slackError('attached_draft_exists'); } }));
    await run(['--recipient-id', 'D0123456789', '--thread-ts', '1712345678.123456', '--message', 'again', '--json']);

    expect(process.exitCode).toBe(1);
    expect(stdout).toBe('');
    expect(lastJsonError()).toEqual({
      code: 'invalid_input',
      message: DRAFT_EXISTS_ERROR.message,
      hint: DRAFT_EXISTS_ERROR.hint,
      retryable: false,
      slack_error: 'attached_draft_exists',
    });
  });

  it('explains it in text mode too, naming the commands that clear it', async () => {
    use(recordingClient({ createDraft: () => { throw slackError('attached_draft_exists'); } }));
    await run(['--recipient-id', 'D0123456789', '--message', 'again']);

    expect(process.exitCode).toBe(1);
    expect(stderr).toContain('already has a draft');
    expect(stderr).toContain('slackcli messages list-drafts');
    expect(stderr).toContain('slackcli messages delete-draft <id> --yes');
    expect(stderr).not.toContain('attached_draft_exists');
  });

  it('leaves any other Slack error as it is', async () => {
    use(recordingClient({ createDraft: () => { throw slackError('channel_not_found'); } }));
    await run(['--recipient-id', 'C0123456789', '--message', 'hi', '--json']);

    expect(lastJsonError()).toMatchObject({ code: 'not_found', slack_error: 'channel_not_found' });
    expect(lastJsonError().message).not.toBe(DRAFT_EXISTS_ERROR.message);
  });

  it('reports the uploaded file IDs when the draft fails after the upload', async () => {
    use(recordingClient({ createDraft: () => { throw slackError('attached_draft_exists'); } }));
    await run(['--recipient-id', 'C0123456789', '--message', 'hi', '--file', chart, '--file', data, '--json']);

    expect(process.exitCode).toBe(1);
    expect(lastJsonError().file_ids).toEqual(['F0000000001', 'F0000000002']);
  });

  it('does not create a draft when Slack names fewer files than were uploaded', async () => {
    const stub = use(recordingClient({
      uploadFilesExternal: () => ({ ok: true, files: [{ id: 'F0000000001' }] }),
    }));
    await run(['--recipient-id', 'C0123456789', '--message', 'hi', '--file', chart, '--file', data, '--json']);

    expect(process.exitCode).toBe(1);
    expect(stub.of('createDraft')).toEqual([]);
    expect(lastJsonError().file_ids).toEqual(['F0000000001']);
    expect(lastJsonError().message).toContain('1 file IDs for 2 uploaded files');
  });

  it('previews files on --dry-run without uploading or drafting', async () => {
    const stub = use(recordingClient());
    await run(['--recipient-id', 'C0123456789', '--message', 'hi', '--file', chart, '--file', data, '--dry-run', '--json']);

    expect(process.exitCode).toBe(0);
    expect(stub.of('uploadFilesExternal')).toEqual([]);
    expect(stub.of('createDraft')).toEqual([]);
    const preview = JSON.parse(stdout);
    expect(preview.dry_run).toBe(true);
    expect(preview.action).toBe('create draft');
    expect(preview.payload).toEqual({ text: 'hi', files: [chart, data], total_size: 'png-bytes'.length + 'a,b\n1,2\n'.length });
  });
});

describe('messages draft options', () => {
  const draft = createMessagesCommand().commands.find((command) => command.name() === 'draft')!;

  it('collects a repeated --file into an array', async () => {
    const command = createMessagesCommand();
    const sub = command.commands.find((candidate) => candidate.name() === 'draft')!;
    let captured: string[] | undefined;
    sub.exitOverride().configureOutput({ writeErr: () => {} })
      .action((options: { file?: string[] }) => { captured = options.file; });

    await command.parseAsync(['draft', '--recipient-id=C123', '--message=hi', '--file', 'a.txt', '--file', 'b.txt'], { from: 'user' });

    expect(captured).toEqual(['a.txt', 'b.txt']);
  });

  it('has --mrkdwn off by default', () => {
    expect(draft.options.find((o) => o.long === '--mrkdwn')?.defaultValue).toBe(false);
  });
});
