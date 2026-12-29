# This build: aking13/slackcli

This repository is [shaharia-lab/slackcli](https://github.com/shaharia-lab/slackcli)
release **v0.21.1** plus the changes listed here. `slackcli --version` prints
`0.21.1-ak.1`.

Command names, flags, help, error codes and code style are upstream's. Where
this build behaves differently, the difference is on this page and nowhere
else, so a later rebase onto a newer upstream release has one list to check.
Everything upstream documents in [README.md](README.md) and
[docs/user-guide](docs/user-guide/README.md) applies unless this page says
otherwise.

## What is different

### `conversations read`

| | Upstream v0.21.1 | This build |
|---|---|---|
| Order of channel history | Oldest first | **Newest first**; `--oldest-first` flips it. A thread is always in order, parent first. |
| `--limit` default | 100 | **20** |
| `--since <when>` | not available | Start of the range: an ISO date or datetime (`2026-07-01`), a duration (`36h`, `7d`, `2w`) or working days (`7wd`). Without an explicit `--limit` it reads every page of the window (200 per call, up to 5,000 messages). Cannot be combined with `--oldest`. |
| `--include-threads` | not available | Fetches each thread's replies; text output prints them under the parent, `--json` puts them in `thread_replies`. |
| Clip transcripts | not included | Included as `transcript` for clips Slack has already transcribed; `--no-include-transcripts` skips the downloads. |
| `--output <file>` | not available | Writes the result to the file (mode 0600, replacing it) instead of stdout, and prints `Wrote N bytes to <file>` on stderr. |

`--json` keeps upstream's top level (`channel_id`, `message_count`,
`next_oldest`, `has_more`, `users`) and adds `since: { spec, oldest_ts }` when
`--since` is used. Each message is:

```
ts, ts_iso, thread_ts, user, user_name, permalink, text, type, reply_count,
is_thread_parent, reactions, bot_id, blocks, attachments, files, transcript,
thread_replies
```

- `files` are Slack's **complete file objects** (`url_private_download`, `mp4`,
  `preview`, `transcription`, ...), not upstream's reduced summary.
- `thread_replies` is `null` unless `--include-threads` fetched replies; each
  reply has the same shape. A thread that could not be fetched keeps `null`
  and a warning goes to stderr; `reply_count` still says replies exist.
- `user_name` and `permalink` are `null` when unknown (a bot message; an app
  token, which has no workspace URL).

### `messages draft`

- `--file <path>`, repeatable: each file is uploaded without being shared
  anywhere and attached to the draft, so nothing is posted. Browser auth is
  checked before the upload. `--json` adds `file_ids`; a failure after the
  upload reports the IDs of files that may remain in Slack. `messages
  send-draft` refuses a draft with files (upstream behaviour): send it from
  Slack.
- The text is stored **exactly as given**, in one plain text element, so
  `messages list-drafts --json` returns the same string and a caller can tell a
  draft a human edited from its own. Upstream formats the text as mrkdwn
  (`*bold*`, `<url|label>`); that is available with `--mrkdwn`.
- Slack allows one draft per thread. Its `attached_draft_exists` error is
  reported as `invalid_input` with a message that says so and names the
  commands that clear it.

### `files` and `search`

- `files list` (new): files of a channel, a user or the workspace, newest
  first, with `--types`, `--limit` and `--page`. `--json` prints complete file
  objects plus `user_name`.
- `files download-all --channel <id>` (new): downloads the channel's newest
  files into `--output` (default `./downloads`), never overwriting (a taken
  name gets `_1`, `_2`, ...). An output directory outside the working
  directory needs `--yes` when stdin is not a terminal, like `files download`.
  Exits 1 when any file failed, after printing the summary.
- `files transcript` **generates** a missing transcript: it calls
  `files.retranscribe` (what Slack's "Generate transcript" button does) and
  polls every 4 seconds for up to `--timeout` seconds (default 120).
  `--no-generate` restores upstream's read-only behaviour. The clip can also be
  named by its message: `--channel <id> --ts <ts>`, plus `--thread-ts <parent>`
  for a thread reply. Only that exact message is used.
- `search files` (removed upstream in v0.19.0): same query, `--in`, `--from`,
  `--limit`, `--page`, `--sort`, `--sort-dir`, `--json` and `--fields` as
  `search messages`; sorted by relevance by default.

### Write safety

- **A command that writes to Slack needs a named workspace when more than one
  is stored.** Every command that takes `--dry-run` is a write. Without
  `--workspace` (or `SLACKCLI_WORKSPACE` for the session) it is refused before
  anything is sent, with the stored workspaces listed. `--dry-run` is held to
  the same rule. With one stored workspace nothing changes. A token variable
  (`SLACKCLI_TOKEN`, `SLACK_BOT_TOKEN`) is left alone: it is already a choice
  the environment made. Implemented once, in `src/lib/write-guard.ts` and the
  `preAction` hook in `src/program.ts`.
- **Workspace names and IDs match whatever their case**, after every exact
  match has failed: `--workspace acmecorp` finds `AcmeCorp`.

### Updates

- `slackcli update` refuses and exits 1: it would install the upstream release
  and silently remove everything above. `slackcli update check` prints the
  installed version without asking GitHub.
- There is no update notice. No command contacts GitHub.
- To update: `git pull && bun install && bun run build` (or `build:linux`).

### Build

- `bun run build:linux` produces `dist/slackcli-linux`, as before. On Bun
  1.4.1 or newer the build is upstream's. On an older Bun, where upstream
  refuses to build, `scripts/build.ts` warns and builds without `--bytecode
  --splitting --format=esm` (slower start-up, same behaviour). If that Bun also
  lacks `--no-compile-autoload-dotenv`, the warning says the binary will load a
  `.env` file from the directory it runs in.
- The tests need Bun 1.4.1 or newer to pass completely. On Bun 1.2.11 six
  upstream tests fail (three in `workspaces.test.ts`, three timing tests in
  `updater.test.ts`), with or without this build's changes.

## Contract with the agents

The web agents' session-start hook and instructions depend on the following,
and `src/commands/session-hook-contract.test.ts` checks it end to end against
a stand-in Slack server:

- `bun install && bun run build:linux` leaves `dist/slackcli-linux`.
- `slackcli auth login-browser --xoxc=... --xoxd=... --workspace-url=...`
  stores a profile; the first one becomes the default; `--workspace-name`
  names it. `--workspace-url` must be a bare `https://<team>.slack.com` origin.
- `~/.config/slackcli/workspaces.json` keeps `workspace_name`,
  `workspace_url`, `xoxc_token` and `xoxd_token` inline for each profile (the
  default `--secret-backend file`). Scripts outside this repository read this
  file directly; `--secret-backend keychain` would move the tokens out of it.
- `slackcli auth list` prints each profile's team ID.
- A draft is created, listed back with its exact text, and deleted with
  `messages draft`, `messages list-drafts --json` and `messages delete-draft
  <id> --yes`.

## Rebasing onto a newer upstream release

1. Rebase `upstream-rebuild`'s commits onto the new tag. Each item above is
   one commit.
2. Expect conflicts in `src/commands/conversations.ts` (the `read` command),
   `src/commands/files.ts`, `src/commands/messages.ts` (the `draft` command),
   `src/commands/update.ts`, `src/index.ts` and `scripts/build.ts`.
3. Run `bun test` and `bunx tsc --noEmit` on Bun 1.4.1 or newer.
4. Bump the suffix in `package.json` (`<upstream version>-ak.<n>`).
