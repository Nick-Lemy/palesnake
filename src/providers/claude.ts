import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { mkdir, writeFile, realpath } from "node:fs/promises";

import { toSession } from "../types";
import type { Session, Message } from "../types";

const claudeHome = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");

export async function readClaudeSession(path: string): Promise<Session> {
  const content = await Bun.file(path).text();

  const records = content
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));

  const nodes = new Map<string, any>();

  for (const record of records) {
    if (record.uuid) {
      nodes.set(record.uuid, record);
    }
  }

  // Find the latest main conversation message.
  const leaf = [...records]
    .reverse()
    .find(
      (record) =>
        !record.isSidechain &&
        record.uuid &&
        (record.type === "user" || record.type === "assistant"),
    );

  if (!leaf) {
    throw new Error("No conversation found.");
  }

  // Reconstruct the active conversation chain.
  const chain: any[] = [];
  const visited = new Set<string>();

  let current = leaf;

  while (current) {
    if (visited.has(current.uuid)) {
      throw new Error("Circular message chain detected.");
    }

    visited.add(current.uuid);
    chain.push(current);

    if (!current.parentUuid) break;

    const parent = nodes.get(current.parentUuid);

    if (!parent) {
      throw new Error("Broken message chain.");
    }

    current = parent;
  }

  chain.reverse();

  const messages: Message[] = [];

  for (const record of chain) {
    if (record.isCompactSummary || record.subtype === "compact_boundary") {
      throw new Error("Compacted sessions are not supported yet.");
    }

    if (record.type !== "user" && record.type !== "assistant") {
      continue;
    }

    // Exclude local commands and harness messages.
    if (
      record.isMeta ||
      record.rowSource === "harness" ||
      record.rowSource === "local"
    ) {
      continue;
    }

    const content = record.message?.content;

    let text = "";

    if (typeof content === "string") {
      text = content;
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (block.type === "thinking" || block.type === "redacted_thinking") {
          continue;
        }

        if (block.type !== "text") {
          throw new Error(`Unsupported content block: ${block.type}`);
        }

        text += block.text;
      }
    }

    if (!text.trim()) continue;

    const previous = messages.at(-1);

    // Claude may split an assistant response across records.
    if (previous?.role === "assistant" && record.type === "assistant") {
      previous.text += "\n" + text;
    } else {
      messages.push({
        role: record.type,
        text,
      });
    }
  }

  return toSession(messages);
}

export async function generateClaudeSession(session: Session) {
  const id = randomUUID();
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

  const events: object[] = [
    {
      type: "mode",
      mode: "normal",
      sessionId: id,
    },
  ];

  let parentUuid: string | null = null;

  for (const [index, turn] of session.turns.entries()) {
    const userId = randomUUID();
    const assistantId = randomUUID();
    const promptId = randomUUID();

    events.push(
      {
        ...common,
        type: "user",
        uuid: userId,
        parentUuid,
        promptId,
        message: {
          role: "user",
          content: turn.user,
        },
        origin: {
          kind: "human",
        },
        promptSource: "typed",
        turnOrigin: "human",
        turnPromptId: promptId,
        turnPosition: {
          promptIndex: index + 1,
          turnIndex: index + 1,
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
              text: turn.assistant,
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
    );

    parentUuid = assistantId;
  }

  const lastTurn = session.turns.at(-1);

  if (lastTurn) {
    events.push({
      type: "last-prompt",
      lastPrompt: lastTurn.user,
      leafUuid: parentUuid,
      sessionId: id,
    });
  }

  const jsonl = events.map((event) => JSON.stringify(event)).join("\n");

  await mkdir(directory, { recursive: true });

  await writeFile(path, jsonl + "\n", {
    flag: "wx",
    mode: 0o600,
  });

  return { id, path };
}
