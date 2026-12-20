# PaleSnake

Switch a saved conversation between Codex and Claude Code. Everything runs locally.

## Install

```sh
curl -fsSL https://raw.githubusercontent.com/Nick-Lemy/palesnake/main/install.sh | sh
```

Available for macOS and Linux (glibc) on ARM64 and x64. Add `~/.local/bin` to your `PATH` if needed. [Direct downloads](https://github.com/Nick-Lemy/palesnake/releases)

## Switch conversations

Run this from your project directory:

```sh
palesnake switch
```

Type part of a title to filter, pick a number, then run the resume command PaleSnake prints. Type `/` to clear the filter or press Enter on a blank line to cancel.

The first switch creates a linked copy. Later switches add new turns to it. Finish the source turn and close the destination session before switching. If both copies have new turns, PaleSnake keeps both histories and stops.

| Command | What it does |
| --- | --- |
| `palesnake list` | Show saved conversations for this project |
| `palesnake migrate codex claude ./session.jsonl` | Make a separate copy of a session file. Swap the providers to go the other way. |
| `palesnake update` | Install the latest release |

PaleSnake carries over messages and tool history without rerunning commands. It reports omitted attachments and other skipped data. Codex forks need their parent files. Claude sessions that have been compacted are unsupported.

## Shell completion

Tab completion loads in new Bash and zsh terminals. To enable it in the same terminal after installing, run:

```sh
source "${XDG_DATA_HOME:-$HOME/.local/share}/palesnake/completion.${SHELL##*/}"
```

See the [development guide](docs/DEVELOPMENT.md) for source builds and tests.
