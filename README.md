# PaleSnake

Move a saved coding session between Codex and Claude Code and pick up in the other CLI. PaleSnake runs locally and creates a new session ID. Your original transcript stays intact.

## Install

```sh
curl -fsSL https://raw.githubusercontent.com/Nick-Lemy/palesnake/main/install.sh | sh
```

Supports macOS and Linux with glibc on ARM64 and x64. The binary includes Bun and installs to `~/.local/bin`. Add that folder to your `PATH` if your shell cannot find `palesnake`. Direct downloads are on the [releases page](https://github.com/Nick-Lemy/palesnake/releases).

## Usage

Make sure `codex` and `claude` are available in your terminal. Wait for the current turn to finish, then pass the saved `.jsonl` file to PaleSnake.

```sh
# Codex to Claude Code
palesnake migrate codex claude "/path/to/codex-session.jsonl"

# Claude Code to Codex
palesnake migrate claude codex "/path/to/claude-session.jsonl"
```

From the original project directory, run the resume command PaleSnake prints. Use `palesnake --help` to see the available commands.

### Find your session file

| Tool | Default location | Override |
| --- | --- | --- |
| Codex | `~/.codex/sessions/YYYY/MM/DD/` | `CODEX_HOME` |
| Claude Code | `~/.claude/projects/<project>/` | `CLAUDE_CONFIG_DIR` |

<details>
<summary>List session files</summary>

```sh
find "${CODEX_HOME:-$HOME/.codex}/sessions" -type f -name '*.jsonl'
find "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects" -type f -name '*.jsonl'
```

</details>

## What carries over

- User and assistant messages stay in order.
- Supported `exec_command` and `Bash` calls stay paired with their results. Other tool activity can carry over as labeled history.
- PaleSnake reports skipped data and never reruns recorded commands.

Use a complete session with its original history. PaleSnake rejects compacted sessions and broken tool call links. The original working directory must still exist when migrating to Claude Code.

## Updates and completion

Run `palesnake update` to install the latest release. If you have v0.1.0, rerun the installer once to get the update command.

The installer sets up Tab completion for new zsh and Bash terminals. Type `palesnake`, add a space, and press Tab.

<details>
<summary>Enable completion in the same terminal</summary>

Paste this into your default zsh or Bash shell to install and load completion in one step.

```sh
(
  set -o pipefail
  curl -fsSL https://raw.githubusercontent.com/Nick-Lemy/palesnake/main/install.sh | sh
) && source "${XDG_DATA_HOME:-$HOME/.local/share}/palesnake/completion.${SHELL##*/}"
```

</details>

For a custom install folder, set `PALESNAKE_INSTALL_DIR` on the `sh` side of the pipe. To skip shell setup during install or update, set `PALESNAKE_SKIP_COMPLETIONS=1`.

## Development

See the [development guide](docs/DEVELOPMENT.md) for running from source, testing, and publishing releases.
