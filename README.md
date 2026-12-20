# PaleSnake

Pick up a saved coding conversation in Codex or Claude Code. PaleSnake runs locally and keeps the conversation history as you switch between the two CLIs.

## Install

```sh
curl -fsSL https://raw.githubusercontent.com/Nick-Lemy/palesnake/main/install.sh | sh
```

Supports macOS and Linux with glibc on ARM64 and x64. The binary includes Bun and installs to `~/.local/bin`. Add that folder to your `PATH` if your shell cannot find `palesnake`. Direct downloads are on the [releases page](https://github.com/Nick-Lemy/palesnake/releases).

## Usage

From your project directory, run:

```sh
palesnake switch
```

Choose a conversation by number. The list shows the provider and saved title, or the first prompt if the conversation has no title. Type part of a title and press Enter to filter the list. Then choose a number from the results. Use `/` to show all conversations again, or press Enter on a blank line to cancel. Use `palesnake list` to view the list without copying anything.

The first switch creates a counterpart in the other CLI. When you come back, pick the copy you last worked in and PaleSnake adds its new turns to the linked copy. Run the resume command PaleSnake prints. Wait for the source turn to finish and exit the destination session before switching. If both copies have new turns, PaleSnake keeps both histories and stops.

### Migrate a session file

If you already have a `.jsonl` file, you can also make a separate copy by passing its path.

```sh
# Codex to Claude Code
palesnake migrate codex claude "/path/to/codex-session.jsonl"

# Claude Code to Codex
palesnake migrate claude codex "/path/to/claude-session.jsonl"
```

Run the printed resume command from the original project directory. Copies made with `migrate` are independent. The picker tracks links for copies it creates with `switch`.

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

Use a complete session with its original history. For Codex forks, keep the parent rollout files available. PaleSnake can use the original Codex messages across compaction and reports omitted attachments. It rejects compacted Claude sessions and broken tool call links. The original working directory must still exist when migrating to Claude Code.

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
