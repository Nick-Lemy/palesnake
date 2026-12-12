import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { mkdir, writeFile, realpath } from "node:fs/promises";

const claudeHome = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");

export async function generateClaudeSession(
  userMessage: string,
  assistantMessage: string,
) {
  const id = randomUUID();
  const userId = randomUUID();
  const assistantId = randomUUID();
  const promptId = randomUUID();

  const timestamp = new Date().toISOString();
  const cwd = await realpath(process.cwd());

  const projectDirectory = cwd.replace(/[^a-zA-Z0-9-]/g, "-");

  const directory = join(claudeHome, "projects", projectDirectory);

  const path = join(directory, `${id}.jsonl`);

  const common = {
    isSidechain: false,
    userType: "external",
    entrypoint: "cli",
    cwd,
    sessionId: id,
    version: "2.1.339",
    timestamp,
  };

  const events = [
    {
      type: "mode",
      mode: "normal",
      sessionId: id,
    },
    {
      ...common,
      type: "user",
      uuid: userId,
      parentUuid: null,
      promptId,
      message: {
        role: "user",
        content: userMessage,
      },
      origin: {
        kind: "human",
      },
      promptSource: "typed",
      turnOrigin: "human",
      turnPromptId: promptId,
      turnPosition: {
        promptIndex: 1,
        turnIndex: 1,
      },
    },
    {
      ...common,
      type: "assistant",
      uuid: assistantId,
      parentUuid: userId,
      session_id: id,
      message: {
        id: `msg_${randomUUID().replaceAll("-", "")}`,
        type: "message",
        role: "assistant",
        model: "claude-opus-5-5",
        content: [
          {
            type: "text",
            text: assistantMessage,
          },
        ],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
      },
    },
    {
      type: "last-prompt",
      lastPrompt: userMessage,
      leafUuid: assistantId,
      sessionId: id,
    },
  ];

  const jsonl = events.map((event) => JSON.stringify(event)).join("\n");

  await mkdir(directory, { recursive: true });

  await writeFile(path, jsonl + "\n", {
    flag: "wx",
    mode: 0o600,
  });

  return { id, path };
}
