import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import pkg from '../package.json';
import { buildCommand, checkBunVersion, COMPILE_FLAGS, MIN_BUN_VERSION, NEWER_BUN_FLAGS, planBuild } from './build';

const EXPECTED_ERROR = (found: string) =>
  `slackcli builds need Bun >= 1.4.1 (found ${found}). ` +
  'See docs/development/build-and-release.md#why-bun-is-pinned';

describe('checkBunVersion', () => {
  it('requires Bun 1.4.1, the first release where --bytecode builds every target', () => {
    expect(MIN_BUN_VERSION).toBe('1.4.1');
  });

  it.each(['1.0.0', '1.3.5', '1.3.14', '1.4.0'])('rejects Bun %s with the documented message', (v) => {
    expect(checkBunVersion(v)).toBe(EXPECTED_ERROR(v));
  });

  it.each(['1.4.1', '1.4.2', '1.5.0', '2.0.0'])('accepts Bun %s', (v) => {
    expect(checkBunVersion(v)).toBeNull();
  });

  it('accepts a canary of a release newer than the minimum', () => {
    expect(checkBunVersion('1.5.0-canary.1')).toBeNull();
    expect(checkBunVersion('1.4.2-canary.3+abc1234')).toBeNull();
  });

  it('rejects a canary that precedes the minimum release', () => {
    expect(checkBunVersion('1.4.1-canary.7')).toBe(EXPECTED_ERROR('1.4.1-canary.7'));
    expect(checkBunVersion('1.4.0-canary.9')).toBe(EXPECTED_ERROR('1.4.0-canary.9'));
  });

  it.each(['', 'garbage', '1.4', '1.5', '2', 'v1.5.0', '1.x', ' 1.5.0'])('rejects an unparseable version %p instead of throwing', (v) => {
    expect(checkBunVersion(v)).toBe(EXPECTED_ERROR(v));
  });

  it('rejects a Bun without Bun.semver (older than 1.0.11) instead of crashing', () => {
    // A version that would otherwise pass, so only the missing order() can reject it.
    expect(checkBunVersion('1.5.0', null)).toBe(EXPECTED_ERROR('1.5.0'));
  });

  it('keeps package.json engines.bun in step with the minimum', () => {
    expect(pkg.engines.bun).toBe(`>=${MIN_BUN_VERSION}`);
  });
});

describe('scripts/build.ts', () => {
  const script = join(import.meta.dir, 'build.ts');

  it('does not check the version or start a build when imported', () => {
    // Without the import.meta.main guard this would exit 1 on an old Bun or
    // compile a binary on a new one; either way 'imported' would not print.
    const res = Bun.spawnSync([process.execPath, '-e', `await import(${JSON.stringify(script)}); console.log('imported')`], {
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(res.stdout.toString().trim()).toBe('imported');
    expect(res.exitCode).toBe(0);
  });

  // Fork change (FORK.md): an older Bun no longer stops the build. The script
  // must say what it leaves out and then go on to `bun build`.
  it('warns and goes on to bun build on an older Bun instead of exiting first', () => {
    const source = readFileSync(script, 'utf8');
    const main = source.slice(source.indexOf('if (import.meta.main)'));
    expect(main).toContain('planBuild(problem, buildHelp)');
    expect(main).toContain('await build(plan.flags)');
    expect(main).not.toContain('process.exit(1)');
  });
});

describe('planBuild', () => {
  const HELP_OLD = '      --compile    Generate a standalone Bun executable\n      --bytecode   Use a bytecode cache\n';
  const HELP_WITH_DOTENV = `${HELP_OLD}      --no-compile-autoload-dotenv   Do not load .env in the executable\n`;

  it('builds with every flag on a supported Bun, with nothing to warn about', () => {
    expect(planBuild(null, '')).toEqual({ flags: COMPILE_FLAGS, warnings: [] });
  });

  it('leaves out the flags an older Bun cannot build with, and says so', () => {
    const plan = planBuild(EXPECTED_ERROR('1.2.11'), HELP_WITH_DOTENV);

    expect(plan.flags).toEqual(['--compile', '--no-compile-autoload-dotenv', '--minify']);
    for (const flag of NEWER_BUN_FLAGS) expect(plan.flags).not.toContain(flag);
    expect(plan.warnings[0]).toBe(EXPECTED_ERROR('1.2.11'));
    expect(plan.warnings[1]).toContain('Building anyway, without --bytecode --splitting --format=esm');
    expect(plan.warnings).toHaveLength(2);
  });

  it('also leaves out the .env switch when this Bun does not have it, and warns what that means', () => {
    const plan = planBuild(EXPECTED_ERROR('1.2.11'), HELP_OLD);

    expect(plan.flags).toEqual(['--compile', '--minify']);
    expect(plan.warnings).toHaveLength(3);
    expect(plan.warnings[2]).toContain('will load a .env file from the directory it is run in');
    expect(plan.warnings[2]).toContain('SLACK_BOT_TOKEN');
  });

  it('keeps the reduced flags a subset of the full ones, in the same order', () => {
    const reduced = planBuild(EXPECTED_ERROR('1.0.0'), '').flags;
    expect(COMPILE_FLAGS.filter((flag) => reduced.includes(flag))).toEqual(reduced);
  });

  it('feeds the planned flags into the build command, keeping target, version and outfile', () => {
    const { flags } = planBuild(EXPECTED_ERROR('1.2.11'), HELP_OLD);
    expect(buildCommand(['--target=bun-linux-x64', '--outfile=dist/slackcli-linux'], '0.21.1-ak.1', flags)).toEqual([
      'bun',
      'build',
      '--compile',
      '--minify',
      '--target=bun-linux-x64',
      '--define',
      '__APP_VERSION__="0.21.1-ak.1"',
      'src/index.ts',
      '--outfile=dist/slackcli-linux',
    ]);
  });
});

describe('package.json build scripts', () => {
  // The web agents' session-start hook runs `bun run build:linux` and copies
  // dist/slackcli-linux: that script name and that path are a contract.
  it('keeps build:linux producing dist/slackcli-linux through scripts/build.ts', () => {
    expect(pkg.scripts['build:linux']).toBe(
      'bun run scripts/build.ts --target=bun-linux-x64 --outfile=dist/slackcli-linux',
    );
  });
});

describe('buildCommand', () => {
  it('turns off .env autoloading in the compiled binary (#577)', () => {
    expect(COMPILE_FLAGS).toContain('--no-compile-autoload-dotenv');
    expect(buildCommand([], '1.2.3')).toContain('--no-compile-autoload-dotenv');
    expect(buildCommand(['--target=bun-linux-x64'], '1.2.3')).toContain('--no-compile-autoload-dotenv');
  });

  it('builds src/index.ts with the shared flags, a sourcemap, the version and the default outfile', () => {
    expect(buildCommand([], '1.2.3')).toEqual([
      'bun',
      'build',
      ...COMPILE_FLAGS,
      '--sourcemap',
      '--define',
      '__APP_VERSION__="1.2.3"',
      'src/index.ts',
      '--outfile=dist/slackcli',
    ]);
  });

  it('drops the sourcemap for a cross-compiled target and keeps the given outfile last', () => {
    const cmd = buildCommand(['--target=bun-windows-x64', '--outfile=dist/slackcli-windows.exe'], '1.2.3');
    expect(cmd).not.toContain('--sourcemap');
    expect(cmd).toContain('--target=bun-windows-x64');
    expect(cmd.at(-1)).toBe('--outfile=dist/slackcli-windows.exe');
    expect(cmd.filter((a) => a.startsWith('--outfile='))).toHaveLength(1);
  });
});

describe('release workflow build step', () => {
  const workflow = readFileSync(join(import.meta.dir, '..', '.github', 'workflows', 'release.yml'), 'utf8');
  const buildLines = workflow.split('\n').filter((l) => /^\s*run: bun build /.test(l));

  it('has exactly one bun build command', () => {
    expect(buildLines).toHaveLength(1);
  });

  // The workflow calls bun build directly, so a flag added to scripts/build.ts
  // alone would never reach a released binary.
  it.each(COMPILE_FLAGS)('passes %s like scripts/build.ts does', (flag) => {
    expect(buildLines[0].trim().split(/\s+/)).toContain(flag);
  });
});
