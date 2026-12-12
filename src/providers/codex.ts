import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { mkdir, writeFile } from "node:fs/promises";

const codexHome = process.env.CODEX_HOME ?? join(homedir(), ".codex");

export async function generateCodexSession(
  userMessage: string,
  assistantMessage: string,
) {
  const id = randomUUID();
  const turnId = randomUUID();

  const now = new Date();
  const timestamp = now.toISOString();
  const unixTime = Math.floor(now.getTime() / 1000);

  const [year, month, day] = timestamp.slice(0, 10).split("-");

  const directory = join(codexHome, "sessions", year, month, day);

  const filename = `rollout-${timestamp.slice(0, 19).replaceAll(":", "-")}-${id}.jsonl`;

  const path = join(directory, filename);

  const events = [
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
            text: userMessage,
          },
        ],
      },
    },
    {
      type: "event_msg",
      payload: {
        type: "user_message",
        message: userMessage,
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
            text: assistantMessage,
          },
        ],
        phase: "final_answer",
      },
    },
    {
      type: "event_msg",
      payload: {
        type: "agent_message",
        message: assistantMessage,
        phase: "final_answer",
      },
    },
    {
      type: "event_msg",
      payload: {
        type: "task_complete",
        turn_id: turnId,
        last_agent_message: assistantMessage,
        completed_at: unixTime,
      },
    },
  ];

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
  await writeFile(path, jsonl + "\n", { flag: "wx" });

  return { id, path };
}
