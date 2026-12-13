# PaleSnake

PaleSnake moves saved coding sessions between Codex and Claude Code. Use it to pick up a conversation in the other tool's CLI.

Migration runs locally. PaleSnake creates a new session with a fresh ID and leaves the original file intact. It preserves the conversation and as much of the recorded tool history as each format can carry.

## Install or update

Once the installer and the first release are published, run this command on macOS or on Linux with glibc. The installer supports ARM64 and x64. The PaleSnake binary includes Bun.

```sh
curl -fsSL https://palesnake.lemy.dev/install.sh | sh
```

PaleSnake installs to `~/.local/bin`. If your shell cannot find it, add that folder to your `PATH`.

```sh
export PATH="$HOME/.local/bin:$PATH"
palesnake --help
```

The installer shows download progress in a terminal and checks the download before replacing the existing binary. Set `PALESNAKE_INSTALL_DIR` on the `sh` side of the pipe to choose another folder.

### Update PaleSnake

```sh
palesnake update
```

This checks the latest published GitHub release. If a different build is available, it replaces the binary in its current folder. If your installed version is `v0.1.0`, run the install command above once to get a release that includes `update`.

To skip shell completion setup during an update, run `PALESNAKE_SKIP_COMPLETIONS=1 palesnake update`.

### Tab completion

If your default shell is zsh or Bash, the installer sets up Tab completion for new terminals. Type `palesnake ` and press Tab to see commands, help flags, providers, and `.jsonl` session files.

To install and enable completion in the same tab, paste this into your default zsh or Bash shell. The installer runs in a separate shell. The last line loads completion into your current shell after a successful install.

```sh
(
  set -o pipefail
  curl -fsSL https://palesnake.lemy.dev/install.sh | sh
) && source "${XDG_DATA_HOME:-$HOME/.local/share}/palesnake/completion.${SHELL##*/}"
```

The installer adds a small block to your shell startup file. To keep your shell files untouched, use `PALESNAKE_SKIP_COMPLETIONS=1` on the `sh` side of the pipe.

## Migrate a session

Check that you can run `codex` and `claude` from your terminal. Use your usual sign-in when you resume the session.

Wait for the source agent to finish its current turn. Find the session's `.jsonl` file, then run the command for the direction you want.

```sh
# Codex to Claude Code
palesnake migrate codex claude "/path/to/codex-session.jsonl"

# Claude Code to Codex
palesnake migrate claude codex "/path/to/claude-session.jsonl"
```

PaleSnake prints the new session ID, the file path, and a resume command. From the original project directory, run the printed `claude --resume` or `codex resume` command.

### Find a session file

| Source | Usual location | Override |
| --- | --- | --- |
| Codex | `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` | `CODEX_HOME` |
| Claude Code | `~/.claude/projects/<encoded-working-directory>/<session-id>.jsonl` | `CLAUDE_CONFIG_DIR` |

You can list the session files from either provider with `find`.

```sh
find "${CODEX_HOME:-$HOME/.codex}/sessions" -type f -name '*.jsonl'
find "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects" -type f -name '*.jsonl'
```

## What carries over

- **Conversation.** User and assistant messages keep their order.
- **Native tool records.** Supported shell calls and their results stay paired. PaleSnake can translate ordinary Codex `exec_command` and Claude Code `Bash` calls. It can also translate a simple Codex Code Mode script that runs one shell command when the saved session records a verifiable exit status.
- **Tool history.** Other calls can carry over as labeled history with their inputs, outputs, and recorded errors. This is how PaleSnake handles complex Code Mode scripts and shell options with no verified equivalent.
- **Omissions.** PaleSnake reports skipped records and omitted tool data, such as unsupported media. The new session uses the destination tool's settings and permissions.

PaleSnake never replays historical commands during migration. Long tool outputs can still take up space in the resumed conversation.

## Current limits

Use a session with finished turns and its original conversation history. PaleSnake stops if the provider has compacted the session or if a tool call and its result cannot be matched. The original working directory must still exist when migrating to Claude Code.

The `sync` command creates a sample session for testing. Continuous sync is planned.

## Development

Working from source requires Bun. See the [Bun installation guide](https://bun.com/docs/installation).

```sh
git clone https://github.com/Nick-Lemy/palesnake.git
cd palesnake
bun install
```

From the checkout, use `bun main.ts` in place of `palesnake` in the examples above.

```sh
bunx tsc --noEmit
bun test
```

Live tests check whether both providers can resume a migrated session and recall information from it. Run them with both CLIs signed in.

```sh
PALESNAKE_LIVE=1 bun test migration.test.ts
```

### Publish a release

Build the four standalone binaries and their checksums.

```sh
bun run build:release
```

Upload the four `dist/palesnake-*` binaries and `dist/SHA256SUMS` with their original names. The installer uses the latest public release from the [PaleSnake releases page](https://github.com/Nick-Lemy/palesnake/releases).

Serve `install.sh` as a static file at `https://palesnake.lemy.dev/install.sh`. For a different release host or a staging release, set `PALESNAKE_RELEASE_URL` to the HTTPS folder that contains the binaries and `SHA256SUMS`.
