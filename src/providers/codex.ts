import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { mkdir, writeFile } from "node:fs/promises";

import { toSession } from "../types";
import type { Session, Message } from "../types";

const codexHome = process.env.CODEX_HOME ?? join(homedir(), ".codex");

export async function readCodexSession(path: string): Promise<Session> {
  const content = await Bun.file(path).text();

  const records = content
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));

  const messages: Message[] = [];

  for (const record of records) {
    if (record.type === "compacted") {
      throw new Error("Compacted sessions are not supported yet.");
    }

    if (record.type !== "response_item") continue;

    const payload = record.payload;

    if (
      payload.type === "function_call" ||
      payload.type === "function_call_output" ||
      payload.type === "custom_tool_call" ||
      payload.type === "custom_tool_call_output"
    ) {
      throw new Error("Tool calls are not supported yet.");
    }

    if (payload.type !== "message") continue;

    if (payload.role !== "user" && payload.role !== "assistant") {
      continue;
    }

    const text = payload.content
      .filter(
        (item: any) =>
          item.type === "input_text" || item.type === "output_text",
      )
      .map((item: any) => item.text)
      .join("\n");

    // Exclude known harness-generated messages.
    if (
      payload.role === "user" &&
      text.trimStart().startsWith("<environment_context>")
    ) {
      continue;
    }

    if (
      payload.content.some(
        (item: any) =>
          item.type !== "input_text" && item.type !== "output_text",
      )
    ) {
      throw new Error("Non-text content is not supported yet.");
    }

    if (!text.trim()) continue;

    messages.push({
      role: payload.role,
      text,
    });
  }

  return toSession(messages);
}

export async function generateCodexSession(session: Session) {
  const id = randomUUID();

  const now = new Date();
  const timestamp = now.toISOString();
  const unixTime = Math.floor(now.getTime() / 1000);

  const [year, month, day] = timestamp.slice(0, 10).split("-");

  const directory = join(codexHome, "sessions", year, month, day);

  const filename = `rollout-${timestamp.slice(0, 19).replaceAll(":", "-")}-${id}.jsonl`;

  const path = join(directory, filename);

  const events: object[] = [
    {
      type: "session_meta",
      payload: {
        id,
        session_id: id,
        timestamp,
        cwd: process.cwd(),
        originator: "codex-tui",
        cli_version: "0.177.3",
        source: "cli",
        thread_source: "user",
        model_provider: "openai",
      },
    },
  ];

  for (const turn of session.turns) {
    const turnId = randomUUID();

    events.push(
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
              text: turn.user,
            },
          ],
        },
      },
      {
        type: "event_msg",
        payload: {
          type: "user_message",
          message: turn.user,
          kind: "plain",
          images: [],
          local_images: [],
          text_elements: [],
        },
      },
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [
            {
              type: "output_text",
              text: turn.assistant,
            },
          ],
          phase: "final_answer",
        },
      },
      {
        type: "event_msg",
        payload: {
          type: "agent_message",
          message: turn.assistant,
          phase: "final_answer",
        },
      },
      {
        type: "event_msg",
        payload: {
          type: "task_complete",
          turn_id: turnId,
          last_agent_message: turn.assistant,
          completed_at: unixTime,
        },
      },
    );
  }

  const jsonl = events
    .map((event, ordinal) =>
      JSON.stringify({
        timestamp,
        ordinal,
        ...event,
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
