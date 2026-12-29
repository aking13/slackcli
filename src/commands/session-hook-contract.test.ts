// What a session-start hook that builds this CLI, and the agents that then
// use it, rely on (see FORK.md, "Contract with the agents"): the exact
// `auth login-browser` lines such a hook runs, the shape of workspaces.json
// that other scripts read directly, and the draft round trip. Through the real CLI in a child process,
// with a local server standing in for Slack. POSIX-only: Windows does not take
// its home from HOME.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { extractDraftText } from '../lib/drafts.ts';
import { parseMrkdwn } from '../lib/mrkdwn.ts';
import { literalTextBlocks } from '../lib/slack-client.ts';
import { FAKE_SLACK_ORIGIN, FAKE_SLACK_PRELOAD, FAKE_SLACK_SERVER_ENV } from '../test-support/fake-slack.ts';

const root = resolve(import.meta.dir, '../..');
const entry = join(root, 'src/index.ts');

// Two workspaces behind one stand-in server, told apart by their token.
const TEAMS: Record<string, { team: string; team_id: string; user_id: string }> = {
  'xoxc-fake-acme': { team: 'AcmeCorp', team_id: 'T0000000001', user_id: 'U0000000001' },
  'xoxc-fake-beta': { team: 'Beta Labs', team_id: 'T0000000002', user_id: 'U0000000002' },
};
// The session cookie as the hook passes it: already URL-decoded, so it holds
// the characters a cookie value has to escape.
const XOXD = 'xoxd-fake+with/slash=';

describe.skipIf(process.platform === 'win32')('session-start hook and agent command contract', () => {
  let home: string;
  let server: ReturnType<typeof Bun.serve>;
  let calls: Array<{ method: string; params: URLSearchParams; cookie: string | null }>;
  let drafts: Array<Record<string, any>>;

  beforeEach(async () => {
    calls = [];
    drafts = [];
    server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: async (request) => {
        const method = new URL(request.url).pathname.replace('/api/', '');
        const params = new URLSearchParams(await request.text());
        calls.push({ method, params, cookie: request.headers.get('cookie') });
        const team = TEAMS[params.get('token') ?? ''];
        if (!team) return Response.json({ ok: false, error: 'invalid_auth' });
        switch (method) {
          case 'auth.test':
            return Response.json({ ok: true, url: `${FAKE_SLACK_ORIGIN}/`, user: 'agent', ...team });
          case 'drafts.create': {
            const draft = {
              id: `Dr000000000${drafts.length + 1}`,
              team_id: team.team_id,
              blocks: JSON.parse(params.get('blocks')!),
              destinations: JSON.parse(params.get('destinations')!),
              file_ids: JSON.parse(params.get('file_ids')!),
              date_created: 1712345678 + drafts.length,
              is_deleted: false,
              is_sent: false,
            };
            // Slack keeps one draft per thread.
            const destination = JSON.stringify(draft.destinations);
            if (drafts.some((existing) => existing.team_id === team.team_id && JSON.stringify(existing.destinations) === destination)) {
              return Response.json({ ok: false, error: 'attached_draft_exists' });
            }
            drafts.push(draft);
            return Response.json({ ok: true, draft: { id: draft.id } });
          }
          case 'drafts.list':
            return Response.json({ ok: true, drafts: drafts.filter((draft) => draft.team_id === team.team_id), files: [], has_more: false });
          case 'drafts.delete':
            drafts = drafts.filter((draft) => draft.id !== params.get('draft_id'));
            return Response.json({ ok: true });
          default:
            return Response.json({ ok: false, error: 'unknown_method' });
        }
      },
    });
    home = await mkdtemp(join(tmpdir(), 'slackcli-hook-'));
  });

  afterEach(async () => {
    await server.stop(true);
    await rm(home, { recursive: true, force: true });
  });

  async function run(args: string[]) {
    const child = Bun.spawn([process.execPath, 'run', '--preload', FAKE_SLACK_PRELOAD, entry, ...args], {
      cwd: home,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      env: {
        ...process.env,
        HOME: home,
        [FAKE_SLACK_SERVER_ENV]: `http://127.0.0.1:${server.port}`,
        SLACKCLI_LOG_LEVEL: 'off',
        SLACKCLI_NO_UPDATE_NOTIFIER: '1',
        SLACKCLI_WORKSPACE: '',
        SLACKCLI_TOKEN: '',
        SLACK_BOT_TOKEN: '',
        NO_COLOR: '1',
      },
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { code, stdout, stderr };
  }

  // The hook's two logins, flag for flag: the first names no workspace and so
  // becomes the default; the second is stored as "betalabs".
  async function loginAsTheHookDoes(): Promise<void> {
    const first = await run([
      'auth', 'login-browser', '--xoxc=xoxc-fake-acme', `--xoxd=${XOXD}`, `--workspace-url=${FAKE_SLACK_ORIGIN}`,
    ]);
    expect({ code: first.code, stderr: first.code ? first.stderr : '' }).toEqual({ code: 0, stderr: '' });
    const second = await run([
      'auth', 'login-browser', '--xoxc=xoxc-fake-beta', `--xoxd=${XOXD}`, `--workspace-url=${FAKE_SLACK_ORIGIN}`,
      '--workspace-name', 'betalabs',
    ]);
    expect({ code: second.code, stderr: second.code ? second.stderr : '' }).toEqual({ code: 0, stderr: '' });
  }

  it('stores both logins inline in workspaces.json, in the shape other scripts read', async () => {
    await loginAsTheHookDoes();

    const path = join(home, '.config', 'slackcli', 'workspaces.json');
    const stored = JSON.parse(await readFile(path, 'utf-8'));
    // Scripts outside this repository read exactly these fields of
    // Object.values(workspaces), matching on workspace_name.
    expect(Object.values(stored.workspaces).map((workspace: any) => ({
      workspace_name: workspace.workspace_name,
      workspace_url: workspace.workspace_url,
      xoxc_token: workspace.xoxc_token,
      xoxd_token: workspace.xoxd_token,
    }))).toEqual([
      { workspace_name: 'AcmeCorp', workspace_url: FAKE_SLACK_ORIGIN, xoxc_token: 'xoxc-fake-acme', xoxd_token: XOXD },
      { workspace_name: 'betalabs', workspace_url: FAKE_SLACK_ORIGIN, xoxc_token: 'xoxc-fake-beta', xoxd_token: XOXD },
    ]);
    expect(Object.keys(stored.workspaces)).toEqual(['T0000000001', 'T0000000002']);
    // The first login is the default, as before.
    expect(stored.default_workspace).toBe('T0000000001');
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    // The cookie goes out percent-encoded, as the browser stores it.
    expect(calls[0].cookie).toContain(`d=${encodeURIComponent(XOXD)}`);
  }, 60_000);

  it('prints both team IDs in "auth list" (a preflight check looks for them)', async () => {
    await loginAsTheHookDoes();
    const result = await run(['auth', 'list']);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain('T0000000001');
    expect(result.stdout).toContain('T0000000002');
    expect(result.stdout).toContain('AcmeCorp');
    expect(result.stdout).toContain('betalabs');
  }, 60_000);

  it('drafts, lists the full text back, and deletes, with the names the instructions use', async () => {
    await loginAsTheHookDoes();
    const text = 'Hello, the *Q3 numbers* are in <https://example.com/report|the report>.\n\nsnake_case_name stays as typed, and so does a very long sentence that a list preview would cut short.';

    const created = await run([
      'messages', 'draft', '--recipient-id', 'D0000000001', '--thread-ts', '1712345678.123456',
      '--message', text, '--workspace', 'acmecorp',
    ]);
    expect({ code: created.code, stderr: created.code ? created.stderr : '' }).toEqual({ code: 0, stderr: '' });
    expect(created.stdout).toContain('Draft ID: Dr0000000001');

    const listed = await run(['messages', 'list-drafts', '--workspace', 'acmecorp', '--json']);
    expect(listed.code).toBe(0);
    expect(JSON.parse(listed.stdout)).toEqual({
      draft_count: 1,
      drafts: [{
        draft_id: 'Dr0000000001',
        channel_id: 'D0000000001',
        // Exactly what was sent: how a caller tells an edited draft from its own.
        text,
        date_created: 1712345678,
        file_ids: [],
        thread_ts: '1712345678.123456',
      }],
    });

    // The other workspace has none.
    const other = await run(['messages', 'list-drafts', '--workspace', 'betalabs', '--json']);
    expect(JSON.parse(other.stdout)).toEqual({ draft_count: 0, drafts: [] });

    // A second draft in the same thread: Slack's refusal, explained.
    const again = await run([
      'messages', 'draft', '--recipient-id', 'D0000000001', '--thread-ts', '1712345678.123456',
      '--message', 'second try', '--workspace', 'acmecorp',
    ]);
    expect(again.code).toBe(1);
    expect(again.stderr).toContain('already has a draft');
    expect(again.stderr).toContain('slackcli messages delete-draft <id> --yes');

    // Not on a terminal, so delete-draft needs --yes.
    const refused = await run(['messages', 'delete-draft', 'Dr0000000001', '--workspace', 'acmecorp']);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain('--yes');
    expect(drafts).toHaveLength(1);

    const deleted = await run(['messages', 'delete-draft', 'Dr0000000001', '--yes', '--workspace', 'acmecorp']);
    expect({ code: deleted.code, stderr: deleted.code ? deleted.stderr : '' }).toEqual({ code: 0, stderr: '' });
    expect(drafts).toEqual([]);
  }, 90_000);

  it('refuses a draft that names no workspace once both are logged in', async () => {
    await loginAsTheHookDoes();
    const result = await run(['messages', 'draft', '--recipient-id', 'D0000000001', '--message', 'hi']);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain('Available: AcmeCorp (T0000000001), betalabs (T0000000002)');
    expect(calls.map((call) => call.method)).toEqual(['auth.test', 'auth.test']);
  }, 60_000);

  it('lets --workspace win over a SLACKCLI_WORKSPACE picked up from a .env file', async () => {
    // Bun loads .env from the working directory when run from source, and so
    // does a binary compiled by a Bun without --no-compile-autoload-dotenv
    // (scripts/build.ts warns). An explicit --workspace is what keeps a stray
    // .env from choosing the workspace.
    await loginAsTheHookDoes();
    await writeFile(join(home, '.env'), 'SLACKCLI_WORKSPACE=betalabs\n');
    const result = await run(['messages', 'list-drafts', '--workspace', 'acmecorp', '--json']);

    expect(result.code).toBe(0);
    // --workspace wins over anything the environment says.
    expect(calls.at(-1)?.params.get('token')).toBe('xoxc-fake-acme');
  }, 60_000);
});

describe('draft text round trip', () => {
  const TRICKY = [
    'plain text',
    '*not bold* _not italic_ ~not struck~ `not code`',
    'snake_case_name and 2*3*4',
    'line one\nline two\n\nline four',
    'mention <@U0123456789> and link <https://example.com|label> stay as typed',
    '  leading and trailing spaces  ',
    'emoji :tada: and unicode ✓ é',
  ];

  it.each(TRICKY)('reads back exactly what was drafted: %j', (text) => {
    expect(extractDraftText(literalTextBlocks(text))).toBe(text);
  });

  it('is why literal is the default: mrkdwn formatting does not read back as typed', () => {
    const text = 'the *Q3 numbers* are in <https://example.com/report|the report>';
    const formatted = parseMrkdwn(text) as unknown as Array<Record<string, unknown>>;
    expect(extractDraftText(formatted)).not.toBe(text);
  });
});
