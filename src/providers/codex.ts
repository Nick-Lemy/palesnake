import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { mkdir, writeFile } from "node:fs/promises";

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

const codexHome = process.env.CODEX_HOME ?? join(homedir(), ".codex");

// Parser

export async function readCodexSession(path: string): Promise<Session> {
  const records = await readJsonl(path);

  const metadataRecord = records.find(
    (record) => record.type === "session_meta",
  );

  const metadata = asObject(metadataRecord?.payload);

  const id = asString(metadata?.id);
  const cwd = asString(metadata?.cwd);

  if (!metadata || !id || !cwd) {
    throw new Error("Invalid Codex session metadata.");
  }

  const events: SessionEvent[] = [];

  let turnId: string | undefined;

  for (const record of records) {
    const payload = asObject(record.payload);

    if (record.type === "compacted") {
      throw new Error("Compacted sessions are not supported yet.");
    }

    if (!payload) continue;

    if (record.type === "event_msg") {
      if (payload.type === "task_started") {
        turnId = asString(payload.turn_id);
      }

      continue;
    }

    if (record.type !== "response_item") continue;

    // These are not ordinary conversation messages.
    if (payload.type === "reasoning" || payload.type === "additional_tools") {
      continue;
    }

    if (payload.type !== "message") {
      throw new Error(`Unsupported Codex response item: ${payload.type}`);
    }

    const role = payload.role;

    if (role !== "user" && role !== "assistant") {
      continue;
    }

    if (!Array.isArray(payload.content)) {
      throw new Error("Invalid Codex message content.");
    }

    const parts: string[] = [];

    for (const item of payload.content) {
      const block = asObject(item);

      if (
        !block ||
        (block.type !== "input_text" && block.type !== "output_text") ||
        typeof block.text !== "string"
      ) {
        throw new Error("Unsupported Codex content block.");
      }

      parts.push(block.text);
    }

    const text = parts.join("\n");

    if (
      role === "user" &&
      text.trimStart().startsWith("<environment_context>")
    ) {
      continue;
    }

    if (!text.trim()) continue;

    const event: MessageEvent = {
      id: asString(payload.id) ?? randomUUID(),
      sequence: events.length,
      timestamp: asString(record.timestamp),
      turnId,
      type: "message",
      role,
      text,
    };

    if (payload.phase === "commentary" || payload.phase === "final_answer") {
      event.phase = payload.phase;
    }

    events.push(event);
  }

  validateTextEvents(events);

  return {
    id,
    provider: "codex",
    providerVersion: asString(metadata.cli_version),
    workingDirectory: cwd,
    gitBranch: asString(asObject(metadata.git)?.branch),
    createdAt: asString(metadata.timestamp),
    events,
  };
}

// Serializer

export async function generateCodexSession(
  session: Session,
): Promise<GeneratedSession> {
  const messages = validateTextEvents(session.events);

  const id = randomUUID();
  const version = getProviderVersion("codex");

  const now = new Date();
  const timestamp = now.toISOString();
  const unixTime = Math.floor(now.getTime() / 1000);

  const year = timestamp.slice(0, 4);
  const month = timestamp.slice(5, 7);
  const day = timestamp.slice(8, 10);

  const directory = join(codexHome, "sessions", year, month, day);

  const filename = `rollout-${timestamp.slice(0, 19).replaceAll(":", "-")}-${id}.jsonl`;

  const path = join(directory, filename);

  const records: JsonObject[] = [
    {
      type: "session_meta",
      payload: {
        id,
        session_id: id,
        timestamp,
        cwd: session.workingDirectory,
        originator: "codex-tui",
        cli_version: version,
        source: "cli",
        thread_source: "user",
        model_provider: "openai",
      },
    },
  ];

  let turnId = "";

  for (const message of messages) {
    if (message.role === "user") {
      turnId = randomUUID();

      records.push(
        {
          type: "event_msg",
          payload: {
            type: "task_started",
            turn_id: turnId,
            started_at: unixTime,
            model_context_window: 475000,
            collaboration_mode_kind: "default",
          },
        },
        {
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [
              {
                type: "input_text",
                text: message.text,
              },
            ],
          },
        },
        {
          type: "event_msg",
          payload: {
            type: "user_message",
            message: message.text,
            kind: "plain",
            images: [],
            local_images: [],
            text_elements: [],
          },
        },
      );

      continue;
    }

    records.push(
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [
            {
              type: "output_text",
              text: message.text,
            },
          ],
          phase: "final_answer",
        },
      },
      {
        type: "event_msg",
        payload: {
          type: "agent_message",
          message: message.text,
          phase: "final_answer",
        },
      },
      {
        type: "event_msg",
        payload: {
          type: "task_complete",
          turn_id: turnId,
          last_agent_message: message.text,
          completed_at: unixTime,
        },
      },
    );
  }

  const jsonl = records
    .map((record, ordinal) =>
      JSON.stringify({
        timestamp,
        ordinal,
        ...record,
      }),
    )
    .join("\n");

  await mkdir(directory, { recursive: true });

  await writeFile(path, jsonl + "\n", {
    flag: "wx",
    mode: 0o600,
  });

  return { id, path };
}
