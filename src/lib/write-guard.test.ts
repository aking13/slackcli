import { describe, expect, it } from 'bun:test';
import type { Command } from 'commander';
import { InvalidInputError } from './cli-errors.ts';
import { commandPath, isRunnable } from './help.ts';
import {
  isSlackWrite,
  requireExplicitWorkspace,
  WorkspaceRequiredError,
  writeNeedsWorkspace,
} from './write-guard.ts';
import type { ResolvedWorkspace } from './workspaces.ts';
import { createProgram } from '../program.ts';

function profile(key: string, name: string): ResolvedWorkspace {
  return {
    key,
    config: {
      workspace_id: key,
      workspace_name: name,
      workspace_url: `https://${name.toLowerCase()}.slack.com`,
      auth_type: 'browser',
      xoxd_token: 'xoxd-test',
      xoxc_token: 'xoxc-test',
    },
  };
}

const ONE = [profile('T0000000001', 'AcmeCorp')];
const TWO = [...ONE, profile('T0000000002', 'betalabs')];
const listing = (profiles: ResolvedWorkspace[]) => {
  let calls = 0;
  return { list: async () => { calls += 1; return profiles; }, calls: () => calls };
};

describe('writeNeedsWorkspace', () => {
  it('refuses only the stored default with more than one profile', () => {
    expect(writeNeedsWorkspace('default', 2)).toBe(true);
    expect(writeNeedsWorkspace('default', 3)).toBe(true);
    expect(writeNeedsWorkspace('default', 1)).toBe(false);
    expect(writeNeedsWorkspace('default', 0)).toBe(false);
    for (const source of ['flag', 'env', 'env_token'] as const) {
      expect(writeNeedsWorkspace(source, 5)).toBe(false);
    }
  });
});

describe('requireExplicitWorkspace', () => {
  it('refuses a write with no --workspace when two profiles are stored, naming them', async () => {
    const attempt = requireExplicitWorkspace(undefined, {}, listing(TWO).list);

    await expect(attempt).rejects.toThrow(WorkspaceRequiredError);
    await expect(requireExplicitWorkspace(undefined, {}, listing(TWO).list)).rejects.toThrow(
      'Multiple workspaces are authenticated, so --workspace <id|name> is required for a command that writes to Slack. ' +
        'Available: AcmeCorp (T0000000001), betalabs (T0000000002)',
    );
  });

  it('is an invalid_input error with a hint', async () => {
    const err = await requireExplicitWorkspace(undefined, {}, listing(TWO).list).catch((caught) => caught);
    expect(err).toBeInstanceOf(InvalidInputError);
    expect(err.code).toBe('invalid_input');
    expect(err.hint).toContain('--workspace <id|name>');
    expect(err.hint).toContain('SLACKCLI_WORKSPACE');
  });

  it('allows it with a single stored profile, or none', async () => {
    await expect(requireExplicitWorkspace(undefined, {}, listing(ONE).list)).resolves.toBeUndefined();
    // No profile at all: the command itself reports "No workspace configured".
    await expect(requireExplicitWorkspace(undefined, {}, listing([]).list)).resolves.toBeUndefined();
  });

  it('allows --workspace without reading the config file', async () => {
    const stored = listing(TWO);
    await expect(requireExplicitWorkspace('betalabs', {}, stored.list)).resolves.toBeUndefined();
    expect(stored.calls()).toBe(0);
  });

  it('accepts SLACKCLI_WORKSPACE as the session\'s explicit choice', async () => {
    const stored = listing(TWO);
    await expect(requireExplicitWorkspace(undefined, { SLACKCLI_WORKSPACE: 'betalabs' }, stored.list)).resolves.toBeUndefined();
    expect(stored.calls()).toBe(0);
  });

  it('does not count a blank SLACKCLI_WORKSPACE as a choice', async () => {
    await expect(requireExplicitWorkspace(undefined, { SLACKCLI_WORKSPACE: '  ' }, listing(TWO).list))
      .rejects.toThrow(WorkspaceRequiredError);
  });

  it('leaves a token variable alone: the stored default is not what would be used', async () => {
    for (const name of ['SLACKCLI_TOKEN', 'SLACK_BOT_TOKEN']) {
      await expect(requireExplicitWorkspace(undefined, { [name]: 'xoxb-test' }, listing(TWO).list)).resolves.toBeUndefined();
    }
  });
});

describe('isSlackWrite', () => {
  const program = createProgram();
  const all: Command[] = [];
  const walk = (cmd: Command) => { for (const child of cmd.commands) { all.push(child); walk(child); } };
  walk(program);
  const runnable = all.filter(isRunnable);
  const writes = runnable.filter(isSlackWrite).map(commandPath);

  it('covers the commands that post, draft, edit, delete, react and change membership', () => {
    for (const path of [
      'slackcli messages send',
      'slackcli messages draft',
      'slackcli messages send-draft',
      'slackcli messages delete-draft',
      'slackcli messages edit',
      'slackcli messages delete',
      'slackcli messages react',
      'slackcli messages schedule',
      'slackcli canvas create',
      'slackcli conversations join',
    ]) {
      expect({ path, guarded: writes.includes(path) }).toEqual({ path, guarded: true });
    }
  });

  it('leaves reads and local commands alone', () => {
    for (const path of [
      'slackcli conversations read',
      'slackcli conversations list',
      'slackcli messages list-drafts',
      'slackcli files list',
      'slackcli files download',
      'slackcli files transcript',
      'slackcli search files',
      'slackcli auth list',
      'slackcli auth login-browser',
    ]) {
      expect({ path, guarded: writes.includes(path) }).toEqual({ path, guarded: false });
    }
  });

  it('finds a --workspace option on every guarded command, so the refusal can always be answered', () => {
    for (const cmd of runnable.filter(isSlackWrite)) {
      const hasWorkspace = cmd.options.some((option) => option.long === '--workspace');
      expect({ path: commandPath(cmd), hasWorkspace }).toEqual({ path: commandPath(cmd), hasWorkspace: true });
    }
  });
});
