// `files list` and `files download-all`, ported from aking13/slackcli (see
// FORK.md). In process, with the Slack client stubbed.
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as authLib from '../lib/auth.ts';
import { confirmedOutputDir, createFilesCommand, downloadFilesTo, localFileName } from './files.ts';
import type { SlackFile } from '../types/index.ts';

const FILES = [
  {
    id: 'F0000000001', name: 'report.pdf', title: 'Report', filetype: 'pdf', pretty_type: 'PDF', size: 2048,
    created: 1712345678, user: 'U0000000001',
    url_private: 'https://files.slack.com/files-pri/T1-F0000000001/report.pdf',
    url_private_download: 'https://files.slack.com/files-pri/T1-F0000000001/download/report.pdf',
  },
  {
    id: 'F0000000002', name: 'chart.png', filetype: 'png', size: 10, created: 1712345600, user: 'U0000000002',
    url_private_download: 'https://files.slack.com/files-pri/T1-F0000000002/download/chart.png',
  },
];
const USERS: Record<string, any> = {
  U0000000001: { id: 'U0000000001', name: 'alice', real_name: 'Alice Example' },
  U0000000002: { id: 'U0000000002', name: 'bob' },
};

type Call = { method: string; args: unknown[] };

function stubClient(overrides: Record<string, (...args: any[]) => unknown> = {}) {
  const calls: Call[] = [];
  const answers: Record<string, (...args: any[]) => unknown> = {
    listFiles: () => ({ ok: true, files: FILES, paging: { count: 100, total: 2, page: 1, pages: 1 } }),
    getUsersInfo: (ids: string[]) => ({ ok: true, users: ids.map((id) => USERS[id]).filter(Boolean) }),
    listConversations: () => ({ ok: true, channels: [{ id: 'C0000000001', name: 'general' }] }),
    fetchFile: (url: string) => new Response(`bytes of ${url.split('/').pop()}`, {
      headers: { 'content-type': 'application/octet-stream' },
    }),
    ...overrides,
  };
  const client = new Proxy({}, {
    get: (_target, prop) => {
      if (prop === 'then') return undefined;
      if (prop === 'workspaceHost') return 'acme';
      return async (...args: unknown[]) => {
        calls.push({ method: String(prop), args });
        const answer = answers[String(prop)];
        return answer ? answer(...args) : { ok: true };
      };
    },
  });
  return { client, calls, of: (method: string) => calls.filter((call) => call.method === method) };
}

describe('files list and download-all', () => {
  let stdout: string;
  let stderr: string;
  let savedExitCode: typeof process.exitCode;
  let savedCwd: string;
  let dir: string;

  beforeEach(async () => {
    stdout = '';
    stderr = '';
    savedExitCode = process.exitCode;
    process.exitCode = 0;
    savedCwd = process.cwd();
    dir = realpathSync(await mkdtemp(join(tmpdir(), 'slackcli-files-')));
    process.chdir(dir);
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
    process.chdir(savedCwd);
    process.exitCode = savedExitCode ?? 0;
    await rm(dir, { recursive: true, force: true });
  });

  function use(stub: ReturnType<typeof stubClient>) {
    spyOn(authLib, 'getAuthenticatedClient').mockResolvedValue(stub.client as any);
    return stub;
  }

  async function run(args: string[]): Promise<void> {
    await createFilesCommand().parseAsync(args, { from: 'user' });
  }

  function lastJsonError(): any {
    return JSON.parse(stderr.trim().split('\n').pop()!).error;
  }

  describe('files list', () => {
    it('lists a channel\'s files with the complete file objects and the uploader\'s name', async () => {
      const stub = use(stubClient());
      await run(['list', '--channel', 'C0000000001', '--json']);

      expect(process.exitCode).toBe(0);
      expect(stub.of('listFiles')[0].args).toEqual([{ channel: 'C0000000001', user: undefined, types: undefined, count: 100, page: 1 }]);
      expect(stub.of('getUsersInfo')[0].args).toEqual([['U0000000001', 'U0000000002']]);
      expect(JSON.parse(stdout)).toEqual({
        file_count: 2,
        paging: { count: 100, total: 2, page: 1, pages: 1 },
        files: [
          { ...FILES[0], user_name: 'Alice Example' },
          { ...FILES[1], user_name: 'bob' },
        ],
      });
    });

    it('passes --user, --types, --limit and --page to Slack', async () => {
      const stub = use(stubClient());
      await run(['list', '--user', 'U0000000001', '--types', 'images,pdfs', '--limit', '50', '--page', '3', '--json']);
      expect(stub.of('listFiles')[0].args).toEqual([{ channel: undefined, user: 'U0000000001', types: 'images,pdfs', count: 50, page: 3 }]);
    });

    it('resolves a channel name', async () => {
      const stub = use(stubClient());
      await run(['list', '--channel', '#general', '--json']);
      expect(stub.of('listFiles')[0].args[0]).toMatchObject({ channel: 'C0000000001' });
    });

    it('keeps only the requested fields with --fields', async () => {
      use(stubClient());
      await run(['list', '--json', '--fields', 'id,user_name,url_private_download']);
      expect(JSON.parse(stdout).files[1]).toEqual({
        id: 'F0000000002',
        user_name: 'bob',
        url_private_download: 'https://files.slack.com/files-pri/T1-F0000000002/download/chart.png',
      });
    });

    it('prints a readable list without --json', async () => {
      use(stubClient());
      await run(['list', '--channel', 'C0000000001']);
      expect(stdout).toContain('Files (2)');
      expect(stdout).toContain('report.pdf');
      expect(stdout).toContain('ID: F0000000001');
      expect(stdout).toContain('@Alice Example');
      expect(stdout).toContain('2 files in total');
    });

    it('prints nothing on stdout when there is no file, even with --json', async () => {
      const stub = use(stubClient({ listFiles: () => ({ ok: true, files: [], paging: { count: 100, total: 0, page: 1, pages: 0 } }) }));
      await run(['list', '--channel', 'C0000000001', '--json']);
      expect(process.exitCode).toBe(0);
      expect(stdout).toBe('');
      expect(stub.of('getUsersInfo')).toEqual([]);
    });

    it.each([
      [['--limit', '0'], '--limit must be a number between 1 and 1000'],
      [['--limit', '1001'], '--limit must be a number between 1 and 1000'],
      [['--limit', 'many'], '--limit must be a number between 1 and 1000'],
      [['--page', '0'], '--page must be a positive integer'],
    ])('refuses %j before any Slack call', async (flags, message) => {
      const stub = use(stubClient());
      await run(['list', ...flags, '--json']);
      expect(process.exitCode).toBe(1);
      expect(stub.calls).toEqual([]);
      expect(lastJsonError()).toMatchObject({ code: 'invalid_input', message });
    });

    it('reports a Slack failure as a JSON error', async () => {
      use(stubClient({
        listFiles: () => {
          throw Object.assign(new Error('Slack API error: channel_not_found'), { slackData: { ok: false, error: 'channel_not_found' } });
        },
      }));
      await run(['list', '--channel', 'C0000000009', '--json']);
      expect(process.exitCode).toBe(1);
      expect(stdout).toBe('');
      expect(lastJsonError()).toMatchObject({ code: 'not_found', slack_error: 'channel_not_found' });
    });
  });

  describe('files download-all', () => {
    it('downloads every file of the channel into ./downloads, owner-only', async () => {
      const stub = use(stubClient());
      await run(['download-all', '--channel', 'C0000000001', '--json']);

      expect(process.exitCode).toBe(0);
      expect(stub.of('listFiles')[0].args).toEqual([{ channel: 'C0000000001', types: undefined, count: 100 }]);
      expect(stub.of('fetchFile').map((call) => call.args[0])).toEqual(FILES.map((file) => file.url_private_download));
      const out = JSON.parse(stdout);
      expect(out).toEqual({
        channel_id: 'C0000000001',
        output_dir: join(dir, 'downloads'),
        downloaded_count: 2,
        failed_count: 0,
        skipped_count: 0,
        files: [
          { id: 'F0000000001', name: 'report.pdf', status: 'downloaded', path: join(dir, 'downloads', 'report.pdf'), bytes: 19 },
          { id: 'F0000000002', name: 'chart.png', status: 'downloaded', path: join(dir, 'downloads', 'chart.png'), bytes: 18 },
        ],
      });
      expect(await readFile(join(dir, 'downloads', 'report.pdf'), 'utf-8')).toBe('bytes of report.pdf');
      if (process.platform !== 'win32') {
        expect((await stat(join(dir, 'downloads', 'report.pdf'))).mode & 0o777).toBe(0o600);
      }
    });

    it('passes --types and --limit, and writes into --output', async () => {
      const stub = use(stubClient());
      await run(['download-all', '--channel', 'C0000000001', '--types', 'images', '--limit', '5', '--output', 'out/files']);

      expect(process.exitCode).toBe(0);
      expect(stub.of('listFiles')[0].args).toEqual([{ channel: 'C0000000001', types: 'images', count: 5 }]);
      expect((await readdir(join(dir, 'out', 'files'))).sort()).toEqual(['chart.png', 'report.pdf']);
      expect(stdout).toContain(join(dir, 'out', 'files', 'chart.png'));
    });

    it('never overwrites: a taken name gets a numeric suffix', async () => {
      await mkdir(join(dir, 'downloads'));
      await writeFile(join(dir, 'downloads', 'report.pdf'), 'mine');
      await writeFile(join(dir, 'downloads', 'report_1.pdf'), 'mine too');
      use(stubClient());
      await run(['download-all', '--channel', 'C0000000001', '--json']);

      expect(await readFile(join(dir, 'downloads', 'report.pdf'), 'utf-8')).toBe('mine');
      expect(await readFile(join(dir, 'downloads', 'report_1.pdf'), 'utf-8')).toBe('mine too');
      expect(await readFile(join(dir, 'downloads', 'report_2.pdf'), 'utf-8')).toBe('bytes of report.pdf');
      expect(JSON.parse(stdout).files[0].path).toBe(join(dir, 'downloads', 'report_2.pdf'));
    });

    it('skips deleted, external and URL-less files, and says why', async () => {
      const stub = use(stubClient({
        listFiles: () => ({
          ok: true,
          files: [
            { id: 'F0000000003', name: 'gone.txt', mode: 'tombstone' },
            { id: 'F0000000004', name: 'sheet', mode: 'external', is_external: true, url_private: 'https://docs.google.com/x' },
            { id: 'F0000000005', name: 'nourl.bin' },
            FILES[1],
          ],
        }),
      }));
      await run(['download-all', '--channel', 'C0000000001', '--json']);

      expect(process.exitCode).toBe(0);
      expect(stub.of('fetchFile')).toHaveLength(1);
      const out = JSON.parse(stdout);
      expect(out).toMatchObject({ downloaded_count: 1, failed_count: 0, skipped_count: 3 });
      expect(out.files.slice(0, 3)).toEqual([
        { id: 'F0000000003', name: 'gone.txt', status: 'skipped', reason: 'deleted' },
        { id: 'F0000000004', name: 'sheet', status: 'skipped', reason: 'stored outside Slack' },
        { id: 'F0000000005', name: 'nourl.bin', status: 'skipped', reason: 'no download URL' },
      ]);
    });

    it('keeps going when one download fails, and exits 1 after the summary', async () => {
      use(stubClient({
        fetchFile: (url: string) => {
          if (url.includes('report.pdf')) throw new Error('Download failed: HTTP 500');
          return new Response('png');
        },
      }));
      await run(['download-all', '--channel', 'C0000000001', '--json']);

      expect(process.exitCode).toBe(1);
      const out = JSON.parse(stdout);
      expect(out).toMatchObject({ downloaded_count: 1, failed_count: 1, skipped_count: 0 });
      expect(out.files[0]).toEqual({ id: 'F0000000001', name: 'report.pdf', status: 'failed', reason: 'Download failed: HTTP 500' });
      expect(await readdir(join(dir, 'downloads'))).toEqual(['chart.png']);
    });

    it('treats a sign-in page as a failure and leaves no file', async () => {
      use(stubClient({
        fetchFile: () => new Response('<html><title>Sign in | Slack</title><body>Authentication required</body></html>', {
          headers: { 'content-type': 'text/html' },
        }),
      }));
      await run(['download-all', '--channel', 'C0000000001', '--json']);

      expect(process.exitCode).toBe(1);
      expect(JSON.parse(stdout).files[0].reason).toContain('sign-in page');
      expect(await readdir(join(dir, 'downloads'))).toEqual([]);
    });

    it('prints nothing and creates no directory when the channel has no files', async () => {
      use(stubClient({ listFiles: () => ({ ok: true, files: [] }) }));
      await run(['download-all', '--channel', 'C0000000001', '--json']);

      expect(process.exitCode).toBe(0);
      expect(stdout).toBe('');
      expect(await readdir(dir)).toEqual([]);
    });

    it('refuses an output directory outside the working directory without --yes, before any Slack call', async () => {
      const outside = realpathSync(await mkdtemp(join(tmpdir(), 'slackcli-outside-')));
      try {
        const stub = use(stubClient());
        await run(['download-all', '--channel', 'C0000000001', '--output', outside, '--json']);

        expect(process.exitCode).toBe(1);
        expect(stub.calls).toEqual([]);
        expect(lastJsonError()).toMatchObject({ code: 'confirmation_required' });
        expect(await readdir(outside)).toEqual([]);

        // With --yes it proceeds.
        stdout = '';
        process.exitCode = 0;
        await run(['download-all', '--channel', 'C0000000001', '--output', outside, '--yes', '--json']);
        expect(process.exitCode).toBe(0);
        expect((await readdir(outside)).sort()).toEqual(['chart.png', 'report.pdf']);
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
    });
  });

  describe('confirmedOutputDir', () => {
    it('returns a directory inside the working directory without confirming', async () => {
      expect(await confirmedOutputDir('./downloads', false)).toBe(join(dir, 'downloads'));
      expect(await confirmedOutputDir('.', false)).toBe(dir);
    });

    it('refuses a traversal unattended and accepts it with --yes', async () => {
      expect(await confirmedOutputDir('../elsewhere', false)).toBeNull();
      expect(await confirmedOutputDir('../elsewhere', true)).toBe(join(dir, '..', 'elsewhere'));
    });
  });
});

describe('localFileName', () => {
  const file = (name: string | undefined, extra: Partial<SlackFile> = {}) => ({ id: 'F0000000001', name, ...extra }) as SlackFile;

  it('keeps an ordinary name', () => {
    expect(localFileName(file('Q3 report (final).pdf'))).toBe('Q3 report (final).pdf');
  });

  it('cannot leave the output directory', () => {
    expect(localFileName(file('../../etc/passwd'))).toBe('.._.._etc_passwd');
    expect(localFileName(file('..\\..\\boot.ini'))).toBe('.._.._boot.ini');
    expect(localFileName(file('/abs/path.txt'))).toBe('_abs_path.txt');
  });

  it('falls back to the file ID for an empty or dots-only name', () => {
    expect(localFileName(file(undefined, { filetype: 'png' }))).toBe('F0000000001.png');
    expect(localFileName(file('..'))).toBe('F0000000001.bin');
    expect(localFileName(file('   '))).toBe('F0000000001.bin');
  });

  it('replaces control characters', () => {
    expect(localFileName(file('a\nb\u0000c.txt'))).toBe('a_b_c.txt');
  });
});

describe('downloadFilesTo', () => {
  it('numbers a name with no extension, and a second file of the same name in one run', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'slackcli-dl-'));
    try {
      const client = { fetchFile: async () => new Response('x') } as any;
      const same = { id: 'F1', name: 'notes', url_private: 'https://files.slack.com/files-pri/T1-F1/notes' } as SlackFile;

      const entries = await downloadFilesTo(client, [same, { ...same, id: 'F2' }], dir);

      expect(entries.map((entry) => entry.path)).toEqual([join(dir, 'notes'), join(dir, 'notes_1')]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
