import type { Command } from 'commander';
import { effectiveSelection } from './auth.ts';
import { InvalidInputError } from './cli-errors.ts';
import { getAllWorkspaceEntries, type ResolvedWorkspace } from './workspaces.ts';
import type { WorkspaceSelectorSource } from '../types/index.ts';

// Write safety of this build (see FORK.md): a command that writes to Slack
// never falls back to the stored default workspace when more than one profile
// is stored. Sending a draft or a message to the wrong workspace cannot be
// taken back, so the target has to be named: `--workspace`, or
// `SLACKCLI_WORKSPACE` for a whole session. A token variable
// (`SLACKCLI_TOKEN` / `SLACK_BOT_TOKEN`) is also a choice the environment
// made, and stays one.
//
// With a single stored profile there is nothing to confuse, and nothing changes.

type Env = Readonly<Record<string, string | undefined>>;

/** A write was asked for without saying which of several workspaces to use. */
export class WorkspaceRequiredError extends InvalidInputError {
  constructor(profiles: ResolvedWorkspace[]) {
    super(
      'Multiple workspaces are authenticated, so --workspace <id|name> is required for a command that writes to Slack. ' +
        `Available: ${profiles.map(describeProfile).join(', ')}`,
      'Re-run with --workspace <id|name>, or set SLACKCLI_WORKSPACE for the session.',
    );
    this.name = 'WorkspaceRequiredError';
  }
}

// `name (key)`: the key is the team ID for a team's first profile, and either
// part works as a --workspace value.
function describeProfile({ key, config }: ResolvedWorkspace): string {
  return `${config.workspace_name} (${key})`;
}

/**
 * Whether a write may run with this selection. Pure. Only the stored default
 * (`source: 'default'`) with more than one stored profile is refused.
 */
export function writeNeedsWorkspace(source: WorkspaceSelectorSource, profileCount: number): boolean {
  return source === 'default' && profileCount > 1;
}

/**
 * Throws WorkspaceRequiredError when a write would use the stored default
 * although several profiles are stored. `list` is the seam tests use in place
 * of the real config file.
 */
export async function requireExplicitWorkspace(
  flag: string | undefined,
  env: Env = process.env,
  list: () => Promise<ResolvedWorkspace[]> = getAllWorkspaceEntries,
): Promise<void> {
  const { source } = effectiveSelection(flag, env);
  // Decided before the config file is read: an explicit choice costs nothing.
  if (source !== 'default') return;
  const profiles = await list();
  if (writeNeedsWorkspace(source, profiles.length)) throw new WorkspaceRequiredError(profiles);
}

/**
 * The commands that write to Slack are exactly those that take `--dry-run`
 * (`src/program.test.ts` holds the tree to that), so a new write command is
 * covered without being listed anywhere.
 */
export function isSlackWrite(command: Command): boolean {
  return command.options.some((option) => option.long === '--dry-run');
}
