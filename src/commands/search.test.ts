import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { createSearchCommand } from './search.ts';
import * as authLib from '../lib/auth.ts';

function subcommand(name: string) {
  return createSearchCommand().commands.find((command) => command.name() === name);
}

function longOptions(name: string): string[] {
  return (subcommand(name)?.options ?? []).map((option) => option.long ?? '');
}

function argumentNames(name: string): Array<{ name: string; required: boolean }> {
  return (subcommand(name)?.registeredArguments ?? []).map((argument) => ({
    name: argument.name(),
    required: argument.required,
  }));
}

describe('search command', () => {
  it('exposes the messages, files, channels and people subcommands', () => {
    const names = createSearchCommand().commands.map((command) => command.name());
    expect(names).toEqual(['messages', 'files', 'channels', 'people']);
  });

  it('gives files the same query and paging options as messages, sorted by relevance', () => {
    expect(argumentNames('files')).toEqual([{ name: 'query', required: false }]);
    expect(longOptions('files')).toEqual(longOptions('messages'));
    const sort = subcommand('files')?.options.find((option) => option.long === '--sort');
    expect(sort?.defaultValue).toBe('score');
  });

  it('makes query OPTIONAL on messages (filter flags can stand in for it)', () => {
    // messages has --in / --from, which become in:/from: query operators, so a
    // search specified entirely by filters is a complete query. The positional
    // is therefore optional; the action rejects a call with neither a query nor
    // a filter.
    expect(argumentNames('messages')).toEqual([{ name: 'query', required: false }]);
    const opts = longOptions('messages');
    expect(opts).toContain('--in');
    expect(opts).toContain('--from');
  });

  it('keeps query REQUIRED on channels and people (no filter flags to stand in)', () => {
    // channels and people have no filter flags; the positional IS the search,
    // so an empty query would degenerate into "list everything" (already served
    // by conversations list / users list). Required positional is intentional.
    expect(argumentNames('channels')).toEqual([{ name: 'query', required: true }]);
    expect(argumentNames('people')).toEqual([{ name: 'query', required: true }]);
    expect(longOptions('channels')).not.toContain('--from');
    expect(longOptions('people')).not.toContain('--from');
  });
});

describe('search messages — filter-only query', () => {
  let stderr: string;
  let authSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    stderr = '';
    spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      stderr += String(chunk);
      return true;
    });
    process.exitCode = 0;
    // The empty-input check runs before any Slack call. If the action ever
    // reached auth, that is the bug this test guards against.
    authSpy = spyOn(authLib, 'getAuthenticatedClient').mockImplementation(() => {
      throw new Error('search messages reached Slack with no query');
    });
  });

  afterEach(() => {
    mock.restore();
    process.exitCode = 0;
  });

  async function run(argv: string[]): Promise<void> {
    await createSearchCommand().parseAsync(['messages', ...argv], { from: 'user' });
  }

  it('rejects a call with neither a query nor a filter (--json invalid_input)', async () => {
    await run(['--json']);
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(stderr)).toMatchObject({ error: { code: 'invalid_input' } });
    expect(authSpy).not.toHaveBeenCalled();
  });

  it('treats a whitespace-only positional as empty', async () => {
    await run(['   ', '--json']);
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(stderr)).toMatchObject({ error: { code: 'invalid_input' } });
    expect(authSpy).not.toHaveBeenCalled();
  });
});

describe('search files', () => {
  let stdout: string;
  let stderr: string;
  let searches: Array<{ query: string; options: unknown }>;

  const MATCHES = [
    {
      id: 'F0000000001', name: 'q3-report.pdf', title: 'Q3 report', filetype: 'pdf', pretty_type: 'PDF', size: 2048,
      user: 'U0000000001', timestamp: 1712345678, channels: ['C0000000001'],
      permalink: 'https://acme.slack.com/files/U0000000001/F0000000001/q3-report.pdf',
      url_private_download: 'https://files.slack.com/files-pri/T1-F0000000001/download/q3-report.pdf',
    },
    { id: 'F0000000002', name: 'notes.txt', filetype: 'text', user: 'U0000000002' },
  ];

  function stub(files: unknown) {
    spyOn(authLib, 'getAuthenticatedClient').mockResolvedValue({
      searchFiles: async (query: string, options: unknown) => {
        searches.push({ query, options });
        if (files instanceof Error) throw files;
        return { ok: true, files };
      },
    } as any);
  }

  beforeEach(() => {
    stdout = '';
    stderr = '';
    searches = [];
    process.exitCode = 0;
    spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      stdout += String(chunk);
      return true;
    });
    spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      stderr += String(chunk);
      return true;
    });
    spyOn(console, 'error').mockImplementation((...args: unknown[]) => { stderr += `${args.join(' ')}\n`; });
  });

  afterEach(() => {
    mock.restore();
    process.exitCode = 0;
  });

  async function run(argv: string[]): Promise<void> {
    await createSearchCommand().parseAsync(['files', ...argv], { from: 'user' });
  }

  it('prints Slack\'s file objects whole, with the query and paging', async () => {
    stub({ total: 12, pagination: { page: 2, page_count: 6 }, matches: MATCHES });
    await run(['report', '--limit', '2', '--page', '2', '--json']);

    expect(process.exitCode).toBe(0);
    expect(searches).toEqual([{ query: 'report', options: { count: 2, page: 2, sort: 'score', sort_dir: 'desc' } }]);
    expect(JSON.parse(stdout)).toEqual({ query: 'report', total: 12, page: 2, pages: 6, matches: MATCHES });
  });

  it('reads the older paging object too', async () => {
    stub({ total: 3, paging: { count: 20, total: 3, page: 1, pages: 2 }, matches: MATCHES });
    await run(['report', '--json']);
    expect(JSON.parse(stdout)).toMatchObject({ page: 1, pages: 2 });
  });

  it('appends --in and --from as operators, and a filter alone is a query', async () => {
    stub({ total: 1, matches: MATCHES.slice(0, 1) });
    await run(['budget', '--in', 'finance', '--from', 'alice', '--sort', 'timestamp', '--sort-dir', 'asc', '--json']);
    await run(['--from', 'alice', '--json']);

    expect(searches.map((search) => search.query)).toEqual(['budget in:finance from:alice', 'from:alice']);
    expect(searches[0].options).toMatchObject({ sort: 'timestamp', sort_dir: 'asc' });
  });

  it('keeps only the requested fields with --fields', async () => {
    stub({ total: 2, matches: MATCHES });
    await run(['report', '--json', '--fields', 'id,name']);
    expect(JSON.parse(stdout).matches).toEqual([
      { id: 'F0000000001', name: 'q3-report.pdf' },
      { id: 'F0000000002', name: 'notes.txt' },
    ]);
  });

  it('prints a readable list without --json, with a hint for the next page', async () => {
    stub({ total: 12, pagination: { page: 1, page_count: 6 }, matches: MATCHES });
    await run(['report']);

    expect(stdout).toContain('File Search Results for "report" (12 total)');
    expect(stdout).toContain('Q3 report');
    expect(stdout).toContain('ID: F0000000001');
    expect(stdout).toContain('https://acme.slack.com/files/U0000000001/F0000000001/q3-report.pdf');
    expect(stdout).toContain('--page 2');
  });

  it('prints nothing on stdout for no match, even with --json', async () => {
    stub({ total: 0, matches: [] });
    await run(['nothing-matches', '--json']);
    expect(process.exitCode).toBe(0);
    expect(stdout).toBe('');
  });

  it('rejects a call with neither a query nor a filter, before any Slack call', async () => {
    const authSpy = spyOn(authLib, 'getAuthenticatedClient');
    await run(['  ', '--json']);
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(stderr)).toMatchObject({ error: { code: 'invalid_input' } });
    expect(authSpy).not.toHaveBeenCalled();
  });

  it('reports a Slack failure as a JSON error', async () => {
    stub(Object.assign(new Error('Slack API error: not_allowed_token_type'), {
      slackData: { ok: false, error: 'not_allowed_token_type' },
    }));
    await run(['report', '--json']);

    expect(process.exitCode).toBe(1);
    expect(stdout).toBe('');
    expect(JSON.parse(stderr.trim().split('\n').pop()!).error).toMatchObject({ slack_error: 'not_allowed_token_type' });
  });
});
