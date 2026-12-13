import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { mkdir, writeFile, realpath } from "node:fs/promises";

import {
  readJsonl,
  asObject,
  asString,
  validateTextEvents,
  getProviderVersion,
} from "../types";

import type {
  Session,
  SessionEvent,
  MessageEvent,
  GeneratedSession,
  JsonObject,
} from "../types";

const claudeHome = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");

// Parser

export async function readClaudeSession(path: string): Promise<Session> {
  const records = await readJsonl(path);

  const nodes = new Map<string, JsonObject>();

  for (const record of records) {
    const uuid = asString(record.uuid);

    if (uuid) {
      nodes.set(uuid, record);
    }
  }

  const leaf = [...records]
    .reverse()
    .find(
      (record) =>
        !record.isSidechain &&
        typeof record.uuid === "string" &&
        (record.type === "user" || record.type === "assistant"),
    );

  if (!leaf) {
    throw new Error("No Claude conversation found.");
  }

  const id = asString(leaf.sessionId);
  const cwd = asString(leaf.cwd);

  if (!id || !cwd) {
    throw new Error("Invalid Claude session metadata.");
  }

  const chain: JsonObject[] = [];
  const visited = new Set<string>();

  let current: JsonObject | undefined = leaf;

  while (current) {
    const uuid = asString(current.uuid);

    if (!uuid) {
      throw new Error("Missing message identifier.");
    }

    if (visited.has(uuid)) {
      throw new Error("Circular message chain detected.");
    }

    visited.add(uuid);
    chain.push(current);

    const parentId = asString(current.parentUuid);

    if (!parentId) break;

    current = nodes.get(parentId);

    if (!current) {
      throw new Error("Broken Claude message chain.");
    }
  }

  chain.reverse();

  const events: SessionEvent[] = [];

  for (const record of chain) {
    if (record.isCompactSummary || record.subtype === "compact_boundary") {
      throw new Error("Compacted sessions are not supported yet.");
    }

    if (record.type !== "user" && record.type !== "assistant") {
      continue;
    }

    if (
      record.isMeta ||
      record.rowSource === "harness" ||
      record.rowSource === "local"
    ) {
      continue;
    }

    const message = asObject(record.message);
    const content = message?.content;

    let text = "";

    if (typeof content === "string") {
      text = content;
    } else if (Array.isArray(content)) {
      for (const item of content) {
        const block = asObject(item);

        if (!block) {
          throw new Error("Invalid Claude content block.");
        }

        if (block.type === "thinking" || block.type === "redacted_thinking") {
          continue;
        }

        if (block.type !== "text" || typeof block.text !== "string") {
          throw new Error(`Unsupported Claude content block: ${block.type}`);
        }

        text += block.text;
      }
    } else {
      throw new Error("Invalid Claude message content.");
    }

    if (!text.trim()) continue;

    const previous = events.at(-1);

    // Claude can split assistant responses across records.
    if (
      previous?.type === "message" &&
      previous.role === "assistant" &&
      record.type === "assistant"
    ) {
      previous.text += "\n" + text;
      continue;
    }

    const event: MessageEvent = {
      id: asString(record.uuid) ?? randomUUID(),
      sequence: events.length,
      timestamp: asString(record.timestamp),
      parentId: asString(record.parentUuid),
      turnId: asString(record.turnPromptId),
      messageGroupId: asString(message?.id),
      type: "message",
      role: record.type,
      text,
    };

    events.push(event);
  }

  validateTextEvents(events);

  return {
    id,
    provider: "claude",
    providerVersion: asString(leaf.version),
    workingDirectory: cwd,
    gitBranch: asString(leaf.gitBranch),
    createdAt: asString(chain[0]?.timestamp),
    updatedAt: asString(leaf.timestamp),
    events,
  };
}

// Serializer

export async function generateClaudeSession(
  session: Session,
): Promise<GeneratedSession> {
  const messages = validateTextEvents(session.events);

  const id = randomUUID();
  const version = getProviderVersion("claude");
  const timestamp = new Date().toISOString();

  const cwd = await realpath(session.workingDirectory);

  const projectDirectory = cwd.replace(/[^a-zA-Z0-9-]/g, "-");

  const directory = join(claudeHome, "projects", projectDirectory);

  const path = join(directory, `${id}.jsonl`);

  const common = {
    isSidechain: false,
    userType: "external",
    entrypoint: "cli",
    cwd,
    sessionId: id,
    version,
    timestamp,
  };

  const records: JsonObject[] = [
    {
      type: "mode",
      mode: "normal",
      sessionId: id,
    },
  ];

  let parentUuid: string | null = null;
  let promptIndex = 0;
  let lastPrompt = "";

  for (const message of messages) {
    const uuid = randomUUID();

    if (message.role === "user") {
      const promptId = randomUUID();

      promptIndex++;
      lastPrompt = message.text;

      records.push({
        ...common,
        type: "user",
        uuid,
        parentUuid,
        promptId,
        message: {
          role: "user",
          content: message.text,
        },
        origin: {
          kind: "human",
        },
        promptSource: "typed",
        turnOrigin: "human",
        turnPromptId: promptId,
        turnPosition: {
          promptIndex,
          turnIndex: promptIndex,
        },
      });
    } else {
      records.push({
        ...common,
        type: "assistant",
        uuid,
        parentUuid,
        session_id: id,
        message: {
          id: `msg_${randomUUID().replaceAll("-", "")}`,
          type: "message",
          role: "assistant",
          model: "claude-opus-5-5",
          content: [
            {
              type: "text",
              text: message.text,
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
      });
    }

    parentUuid = uuid;
  }

  records.push({
    type: "last-prompt",
    lastPrompt,
    leafUuid: parentUuid,
    sessionId: id,
  });

  const jsonl = records.map((record) => JSON.stringify(record)).join("\n");

  await mkdir(directory, { recursive: true });

  await writeFile(path, jsonl + "\n", {
    flag: "wx",
    mode: 0o600,
  });

  return { id, path };
}
