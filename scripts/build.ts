#!/usr/bin/env bun
/**
 * Compile slackcli, injecting package.json version as __APP_VERSION__.
 * Usage: bun run scripts/build.ts [extra bun build args...]
 * Example: bun run scripts/build.ts --target=bun-linux-x64 --outfile=dist/slackcli-linux
 */
import { join } from 'node:path';

/**
 * Oldest Bun that can build slackcli: the first release where `--bytecode`
 * works with `--format=esm` for every target we ship. Move it together with
 * the Bun pin in the workflows (docs/development/build-and-release.md).
 */
export const MIN_BUN_VERSION = '1.4.1';

// A full MAJOR.MINOR.PATCH version with optional prerelease and build parts —
// the shape Bun.version always has.
const FULL_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/**
 * Returns an error message when `bunVersion` is older than MIN_BUN_VERSION or
 * is not a full version, otherwise null. Uses Bun.semver.order rather than
 * Bun.semver.satisfies, which rejects every prerelease and so would turn away
 * a newer canary such as 1.5.0-canary.1. order() is lenient about malformed
 * input (it ranks "1.4" above "1.4.1", and throws on "garbage"), hence the
 * shape check first. Bun.semver itself only exists from Bun 1.0.11, so
 * `order` is optional: without it the Bun is too old by definition.
 */
export function checkBunVersion(
  bunVersion: string,
  order: typeof Bun.semver.order | null | undefined = Bun.semver?.order,
): string | null {
  const supported = !!order && FULL_VERSION.test(bunVersion) && order(bunVersion, MIN_BUN_VERSION) >= 0;
  if (supported) return null;
  return (
    `slackcli builds need Bun >= ${MIN_BUN_VERSION} (found ${bunVersion}). ` +
    'See docs/development/build-and-release.md#why-bun-is-pinned'
  );
}

/**
 * The `bun build` flags every shipped binary needs, shared with the release
 * workflow's build step (scripts/build.test.ts checks it carries all of them).
 */
export const COMPILE_FLAGS = [
  '--compile',
  // A standalone executable otherwise loads .env from whatever directory it
  // runs in, so a project's SLACK_BOT_TOKEN or SLACKCLI_WORKSPACE would switch
  // slackcli's identity on `cd` (#577). Settings come from the process
  // environment only.
  '--no-compile-autoload-dotenv',
  '--minify',
  // Precompiled bytecode roughly halves cold start for a few MB of binary
  // (#137). --bytecode defaults the output to CJS; --format=esm keeps the
  // module semantics of a plain build and is what --splitting requires.
  '--bytecode',
  '--splitting',
  '--format=esm',
];

/** The flags that need MIN_BUN_VERSION: an older Bun builds without them. */
export const NEWER_BUN_FLAGS = ['--bytecode', '--splitting', '--format=esm'];

const DOTENV_FLAG = '--no-compile-autoload-dotenv';

export interface BuildPlan {
  /** The `bun build` flags to compile with. */
  flags: string[];
  /** What the reduced build loses, one line each; empty for a full build. */
  warnings: string[];
}

/**
 * Which flags to build with on this Bun (fork change, see FORK.md). Upstream
 * refuses to build below MIN_BUN_VERSION. This build is compiled from source
 * wherever it is used (`bun run build:linux` in a session-start hook), on
 * whatever Bun that machine has, and a refusal there means no slackcli at all.
 * So an older Bun still produces a working binary, without the start-up
 * optimisations it cannot do, and says what is missing.
 *
 * `problem` is checkBunVersion()'s answer and `buildHelp` the text of
 * `bun build --help`, which tells whether this Bun knows the .env switch. Pure.
 */
export function planBuild(problem: string | null, buildHelp: string): BuildPlan {
  if (problem === null) return { flags: COMPILE_FLAGS, warnings: [] };

  const hasDotenvFlag = buildHelp.includes(DOTENV_FLAG);
  const flags = COMPILE_FLAGS.filter(
    (flag) => !NEWER_BUN_FLAGS.includes(flag) && (flag !== DOTENV_FLAG || hasDotenvFlag),
  );
  const warnings = [
    problem,
    `Building anyway, without ${NEWER_BUN_FLAGS.join(' ')}: the binary works the same but starts more slowly.`,
  ];
  if (!hasDotenvFlag) {
    warnings.push(
      `This Bun has no ${DOTENV_FLAG}: the binary will load a .env file from the directory it is run in, ` +
        'so a SLACK_BOT_TOKEN, SLACKCLI_TOKEN or SLACKCLI_WORKSPACE in one changes which workspace it uses.',
    );
  }
  return { flags, warnings };
}

/**
 * The `bun build` command line for `args` (this script's own arguments) and
 * the package version. Pure, so the tests can check it on any Bun.
 */
export function buildCommand(args: string[], version: string, flags: string[] = COMPILE_FLAGS): string[] {
  const outfileArg = args.find((a) => a.startsWith('--outfile='));
  const outfile = outfileArg?.slice('--outfile='.length) ?? 'dist/slackcli';
  const extraArgs = args.filter((a) => !a.startsWith('--outfile='));
  const hasTarget = extraArgs.some((a) => a.startsWith('--target='));
  return [
    'bun',
    'build',
    ...flags,
    ...(hasTarget ? [] : ['--sourcemap']),
    ...extraArgs,
    '--define',
    `__APP_VERSION__=${JSON.stringify(version)}`,
    'src/index.ts',
    `--outfile=${outfile}`,
  ];
}

async function build(flags: string[]): Promise<never> {
  // Imported here, after the version check: Bun 1.0.0 cannot import a named
  // export from JSON, and a top-level import would fail before the check ran.
  const { version } = await import('../package.json');
  const cwd = join(import.meta.dir, '..');

  const result = Bun.spawnSync(buildCommand(process.argv.slice(2), version, flags), {
    stdout: 'inherit',
    stderr: 'inherit',
    cwd,
  });

  process.exit(result.exitCode ?? 1);
}

// Guarded so the tests can import checkBunVersion without starting a build.
if (import.meta.main) {
  const problem = checkBunVersion(Bun.version);
  // Asked only on an older Bun: a supported one needs no help text.
  const buildHelp = problem === null
    ? ''
    : Bun.spawnSync(['bun', 'build', '--help'], { stdout: 'pipe', stderr: 'pipe' }).stdout.toString();
  const plan = planBuild(problem, buildHelp);
  for (const warning of plan.warnings) console.error(`warning: ${warning}`);
  await build(plan.flags);
}
