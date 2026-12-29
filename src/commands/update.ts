import { Command } from 'commander';
import { error, info } from '../lib/formatter.ts';
import { FORK_REPO, selfUpdateNotice, UPSTREAM_REPO } from '../lib/fork.ts';
import { describeCommand, type CommandHelp } from '../lib/help.ts';
import { getAppVersion } from '../version.ts';

// Self-update is turned off in this build (see FORK.md and src/lib/fork.ts):
// upstream's `update` downloads the shaharia-lab/slackcli release and replaces
// the running binary, which would silently remove everything this build adds.
// The commands stay, so a script or a habit that runs them gets an answer
// instead of "unknown command"; neither touches the network or the binary.
// `src/lib/updater.ts` is kept as upstream wrote it and is no longer called.

// --help content, kept apart from the command chains below (#324).
const HELP = {
  group: {
    summary: 'Explain how this build is updated',
    description:
      `Self-update is turned off: this build comes from ${FORK_REPO}, and the ${UPSTREAM_REPO} release that ` +
      'upstream\'s "update" installs would replace it. It prints how to update instead and exits 1, ' +
      'changing nothing. Use "update check" to print the installed version.',
    examples: [
      'slackcli update check',
      'slackcli update',
    ],
    notes: [
      'Never downloads anything and never replaces the binary. Exits 1, so a script that expected an update notices.',
      `To update, rebuild from ${FORK_REPO}: git pull && bun install && bun run build (or build:linux).`,
      'There is no update notice either: no command checks GitHub for a newer release.',
    ],
  },
  check: {
    summary: 'Print the installed version of this build',
    description:
      'Print the installed version and where this build comes from. It does not ask GitHub for anything: ' +
      `a newer ${UPSTREAM_REPO} release is not an update for this build.`,
    examples: ['slackcli update check'],
    notes: [
      'Makes no network request and changes nothing. Exits 0.',
      `To see whether ${FORK_REPO} has moved, compare with its default branch: git fetch && git log HEAD..origin/main.`,
    ],
  },
} satisfies Record<string, CommandHelp>;

export function createUpdateCommand(): Command {
  const update = describeCommand(new Command('update'), HELP.group)
    .action(() => {
      const [headline, ...rest] = selfUpdateNotice(getAppVersion());
      // The hint is printed indented; keep its second line under the first.
      error(headline, rest.join('\n   '));
      process.exitCode = 1;
    });

  describeCommand(update.command('check'), HELP.check)
    .action(() => {
      info(`Current version: v${getAppVersion()}`);
      for (const line of selfUpdateNotice(getAppVersion())) info(line);
    });

  return update;
}
