// The explicit-workspace rule for writes (see FORK.md), through the real CLI:
// a child process with two stored profiles and a local server standing in for
// Slack, so a refused write can be shown to have sent nothing. POSIX-only:
// Windows does not take its home from HOME.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { FAKE_SLACK_ORIGIN, FAKE_SLACK_PRELOAD, FAKE_SLACK_SERVER_ENV } from '../test-support/fake-slack.ts';

const root = resolve(import.meta.dir, '../..');
const entry = join(root, 'src/index.ts');

const browserProfile = (id: string, name: string) => ({
  workspace_id: id,
  workspace_name: name,
  workspace_url: FAKE_SLACK_ORIGIN,
  auth_type: 'browser',
  xoxd_token: 'xoxd-fake',
  xoxc_token: 'xoxc-fake',
});

describe.skipIf(process.platform === 'win32')('writes need --workspace when several are stored', () => {
  let home: string;
  let server: ReturnType<typeof Bun.serve>;
  let calls: Array<{ method: string; params: URLSearchParams }>;

  async function store(workspaces: Record<string, unknown>, defaultWorkspace: string): Promise<void> {
    const configDir = join(home, '.config', 'slackcli');
    await mkdir(configDir, { recursive: true, mode: 0o700 });
    await writeFile(
      join(configDir, 'workspaces.json'),
      JSON.stringify({ default_workspace: defaultWorkspace, workspaces }),
      { mode: 0o600 },
    );
  }

  beforeEach(async () => {
    calls = [];
    server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: async (request) => {
        const method = new URL(request.url).pathname.replace('/api/', '');
        calls.push({ method, params: new URLSearchParams(await request.text()) });
        switch (method) {
          case 'drafts.create':
            return Response.json({ ok: true, draft: { id: 'Dr0123456789' } });
          case 'drafts.list':
            return Response.json({ ok: true, drafts: [], files: [], has_more: false });
          case 'chat.postMessage':
            return Response.json({ ok: true, channel: 'C0123456789', ts: '1712345678.123456' });
          case 'chat.getPermalink':
            return Response.json({ ok: true, permalink: 'https://acme.slack.com/archives/C0123456789/p1712345678123456' });
          default:
            return Response.json({ ok: false, error: 'unknown_method' });
        }
      },
    });
    home = await mkdtemp(join(tmpdir(), 'slackcli-guard-'));
    await store({
      T0000000001: browserProfile('T0000000001', 'AcmeCorp'),
      T0000000002: browserProfile('T0000000002', 'betalabs'),
    }, 'T0000000001');
  });

  afterEach(async () => {
    await server.stop(true);
    await rm(home, { recursive: true, force: true });
  });

  async function run(args: string[], env: Record<string, string> = {}) {
    const child = Bun.spawn([process.execPath, 'run', '--preload', FAKE_SLACK_PRELOAD, entry, ...args], {
      cwd: root,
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
        ...env,
      },
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { code, stdout, stderr };
  }

  const DRAFT = ['messages', 'draft', '--recipient-id', 'C0123456789', '--message', 'for review'];
  const methods = () => calls.map((call) => call.method);

  it('refuses a draft with no --workspace and sends nothing to Slack', async () => {
    const result = await run(DRAFT);

    expect(result.code).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('Multiple workspaces are authenticated, so --workspace <id|name> is required');
    expect(result.stderr).toContain('Available: AcmeCorp (T0000000001), betalabs (T0000000002)');
    expect(calls).toEqual([]);
  }, 30_000);

  it('reports the refusal as an invalid_input JSON error under --json', async () => {
    const result = await run([...DRAFT, '--json']);

    expect(result.code).toBe(1);
    expect(result.stdout).toBe('');
    const { error } = JSON.parse(result.stderr.trim().split('\n').pop()!);
    expect(error.code).toBe('invalid_input');
    expect(error.message).toContain('--workspace <id|name> is required');
    expect(error.hint).toContain('SLACKCLI_WORKSPACE');
    expect(calls).toEqual([]);
  }, 30_000);

  it('refuses --dry-run and a direct send the same way', async () => {
    const dryRun = await run([...DRAFT, '--dry-run']);
    const send = await run(['messages', 'send', '--recipient-id', 'C0123456789', '--message', 'hi']);

    expect(dryRun.code).toBe(1);
    expect(send.code).toBe(1);
    expect(send.stderr).toContain('--workspace <id|name> is required');
    expect(calls).toEqual([]);
  }, 30_000);

  it('creates the draft with --workspace, matched by name whatever its case', async () => {
    const result = await run([...DRAFT, '--workspace', 'ACMECORP', '--json']);

    expect(result.stderr).not.toContain('Multiple workspaces');
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ channel_id: 'C0123456789', draft_id: 'Dr0123456789' });
    expect(methods()).toEqual(['drafts.create']);
    // The text is stored as typed, in one plain element.
    const blocks = JSON.parse(calls[0].params.get('blocks')!);
    expect(blocks[0].elements[0].elements).toEqual([{ type: 'text', text: 'for review' }]);
    expect(calls[0].params.get('file_ids')).toBe('[]');
  }, 30_000);

  it('accepts SLACKCLI_WORKSPACE as the explicit choice', async () => {
    const result = await run([...DRAFT, '--json'], { SLACKCLI_WORKSPACE: 'betalabs' });

    expect(result.code).toBe(0);
    expect(methods()).toEqual(['drafts.create']);
  }, 30_000);

  it('lets a read use the stored default', async () => {
    const result = await run(['messages', 'list-drafts', '--json']);

    expect(result.stderr).not.toContain('Multiple workspaces');
    expect(result.code).toBe(0);
    expect(methods()).toEqual(['drafts.list']);
  }, 30_000);

  it('asks for nothing when a single workspace is stored', async () => {
    await store({ T0000000001: browserProfile('T0000000001', 'AcmeCorp') }, 'T0000000001');
    const result = await run([...DRAFT, '--json']);

    expect(result.code).toBe(0);
    expect(methods()).toEqual(['drafts.create']);
  }, 30_000);
});
