# PaleSnake

PaleSnake moves saved coding sessions between Codex and Claude Code. Use it to pick up a conversation in the other tool's CLI.

Migration runs locally. PaleSnake creates a new session with a fresh ID and leaves the original file intact. It preserves the conversation and as much of the recorded tool history as each format can carry.

## Get started

Install [Bun](https://bun.com/) and both coding tools. Check that you can run `codex` and `claude` from your terminal. Use your usual sign-in when you resume the session.

```sh
git clone https://github.com/Nick-Lemy/palesnake.git
cd palesnake
bun install
```

Wait for the source agent to finish its current turn. Find the session's `.jsonl` file, then run the command for the direction you want.

```sh
# Codex to Claude Code
bun main.ts migrate codex claude "/path/to/codex-session.jsonl"

# Claude Code to Codex
bun main.ts migrate claude codex "/path/to/claude-session.jsonl"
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

```sh
bunx tsc --noEmit
bun test
```

Live tests check whether both providers can resume a migrated session and recall information from it. Run them with both CLIs signed in.

```sh
PALESNAKE_LIVE=1 bun test migration.test.ts
```
