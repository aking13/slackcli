// What makes this build a fork (see FORK.md). It is built from
// aking13/slackcli, on top of an upstream shaharia-lab/slackcli release, and
// carries behaviour upstream does not have. Upstream's release binary would
// silently drop that behaviour, so this build never installs one, and never
// advertises one.

/** Where this build comes from, and where an update has to come from. */
export const FORK_REPO = 'aking13/slackcli';
export const FORK_URL = `https://github.com/${FORK_REPO}`;
/** The project this build is based on. */
export const UPSTREAM_REPO = 'shaharia-lab/slackcli';

/**
 * Why `slackcli update` does nothing here, and what to do instead. One line
 * per sentence, for the terminal.
 */
export function selfUpdateNotice(version: string): string[] {
  return [
    `This slackcli (v${version}) is built from ${FORK_URL} and does not update itself.`,
    `Self-update installs the ${UPSTREAM_REPO} release, which lacks this build's changes, so it is turned off.`,
    `To update, rebuild from ${FORK_REPO}: git pull && bun install && bun run build`,
  ];
}
