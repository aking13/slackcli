// Self-update is turned off in this build (see FORK.md): `update` must never
// download or install anything, and nothing checks GitHub for a release.
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import packageJson from '../../package.json';
import * as updater from '../lib/updater.ts';
import { FORK_REPO, FORK_URL, selfUpdateNotice, UPSTREAM_REPO } from '../lib/fork.ts';
import { createUpdateCommand } from './update.ts';

const root = resolve(import.meta.dir, '../..');

describe('update (self-update turned off)', () => {
  let stdout: string;
  let stderr: string;
  let savedExitCode: typeof process.exitCode;
  let fetchSpy: ReturnType<typeof spyOn>;
  let performSpy: ReturnType<typeof spyOn>;
  let checkSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    stdout = '';
    stderr = '';
    savedExitCode = process.exitCode;
    process.exitCode = 0;
    spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      stdout += chunk.toString();
      return true;
    }) as typeof process.stdout.write);
    spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      stderr += chunk.toString();
      return true;
    }) as typeof process.stderr.write);
    spyOn(console, 'error').mockImplementation((...args: unknown[]) => { stderr += `${args.join(' ')}\n`; });
    fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((() => {
      throw new Error('update must not touch the network');
    }) as unknown as typeof fetch);
    performSpy = spyOn(updater, 'performUpdate').mockResolvedValue(undefined);
    checkSpy = spyOn(updater, 'checkForUpdates').mockResolvedValue({ updateAvailable: true, currentVersion: '0', latestVersion: 'v9' });
  });

  afterEach(() => {
    mock.restore();
    process.exitCode = savedExitCode ?? 0;
  });

  async function run(args: string[]): Promise<void> {
    await createUpdateCommand().parseAsync(args, { from: 'user' });
  }

  it('refuses to update, says where this build comes from, and exits 1', async () => {
    await run([]);

    expect(process.exitCode).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toContain(`This slackcli (v${packageJson.version}) is built from ${FORK_URL} and does not update itself.`);
    expect(stderr).toContain(`Self-update installs the ${UPSTREAM_REPO} release`);
    expect(stderr).toContain('git pull && bun install && bun run build');
  });

  it('downloads nothing and never calls the updater', async () => {
    await run([]);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(performSpy).not.toHaveBeenCalled();
    expect(checkSpy).not.toHaveBeenCalled();
  });

  it('prints the installed version for "update check", without asking GitHub', async () => {
    await run(['check']);

    expect(process.exitCode).toBe(0);
    expect(stdout).toContain(`Current version: v${packageJson.version}`);
    expect(stdout).toContain(FORK_URL);
    expect(stdout).not.toContain('Update available');
    expect(stdout).not.toContain('latest version');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(checkSpy).not.toHaveBeenCalled();
  });
});

describe('selfUpdateNotice', () => {
  it('names the version, this build\'s repository and the rebuild command', () => {
    const notice = selfUpdateNotice('1.2.3-ak.4').join('\n');
    expect(notice).toContain('v1.2.3-ak.4');
    expect(notice).toContain(FORK_REPO);
    expect(notice).toContain('bun run build');
  });
});

describe('nothing in the CLI reaches the updater', () => {
  // The updater module is kept as upstream wrote it; what keeps this build
  // from replacing itself is that no entry point imports it.
  it.each(['src/index.ts', 'src/program.ts', 'src/commands/update.ts'])('%s does not import updater.ts', async (path) => {
    const source = await readFile(join(root, path), 'utf-8');
    expect(source).not.toMatch(/from\s+['"][^'"]*updater(\.ts)?['"]/);
  });

  it('starts no update check when the CLI starts', async () => {
    const source = await readFile(join(root, 'src/index.ts'), 'utf-8');
    expect(source).not.toContain('notifyIfUpdateAvailable(');
  });
});

describe('version', () => {
  it('identifies this build: an upstream version with an -ak.N suffix', () => {
    expect(packageJson.version).toMatch(/^\d+\.\d+\.\d+-ak\.\d+$/);
  });
});
