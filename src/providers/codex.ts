import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  readJsonl,
  writeSessionFile,
  asObject,
  asString,
  conversationTurns,
  migrationReport,
  parseToolInput,
  planToolBatch,
  readToolOutput,
  getProviderVersion,
} from "../types";

import type {
  Session,
  SessionEvent,
  MessageEvent,
  GeneratedSession,
  PreparedSession,
  JsonObject,
  ToolCallEvent,
  ToolResultEvent,
} from "../types";

export const codexHome = process.env.CODEX_HOME ?? join(homedir(), ".codex");

function simpleCellCommand(script: string): string | undefined {
  // Match a single call with one JSON string literal. Never evaluate the cell.
  const match = script.match(/^\s*text\(\(await tools\.exec_command\(\{\s*(?:cmd|"cmd"|'cmd')\s*:\s*("(?:[^"\\\r\n]|\\.)*")\s*\}\)\)\.output\)\s*;?\s*$/);
  if (!match?.[1]) return;
  const input = parseToolInput(`{"cmd":${match[1]}}`);
  if (input.format === "json") return asString(input.value.cmd);
}

function readShellOutcome(
  call: ToolCallEvent,
  result: ToolResultEvent,
  commands: JsonObject[],
  cwd: string,
) {
  if (call.nativeType === "custom_tool_call" && call.shellCommand) {
    const command = commands.length === 1 ? commands[0] : undefined;
    const argv = command?.command;
    const blocks = result.output?.format === "blocks" ? result.output.value : undefined;
    // The cell and executor IDs differ. Require a single observed execution in the
    // same call interval, with matching command, working directory and printed output.
    if (
      command?.source === "unified_exec_startup" &&
      (command.status === "completed" || command.status === "failed") &&
      (command.cwd === cwd || command.cwd === pathToFileURL(cwd).href) &&
      Array.isArray(argv) && argv.length === 3 && typeof argv[0] === "string" &&
      /\/(?:bash|zsh|sh)$/.test(argv[0]) && (argv[1] === "-lc" || argv[1] === "-c") &&
      argv[2] === call.shellCommand &&
      blocks?.length === 2 && /^Script completed\nWall time:?(?: [\d.]+) seconds\nOutput:\n$/.test(blocks[0]?.text ?? "") &&
      typeof command.aggregated_output === "string" && blocks[1]?.text === command.aggregated_output &&
      typeof command.exit_code === "number" && Number.isSafeInteger(command.exit_code)
    ) {
      result.exitCode = command.exit_code;
      result.isError = command.exit_code !== 0;
      const duration = asObject(command.duration);
      if (typeof duration?.secs === "number" && typeof duration.nanos === "number") {
        result.durationMs = duration.secs * 1000 + duration.nanos / 1_000_000;
      }
    }
    return;
  }

  if (call.nativeType !== "function_call" || call.name !== "exec_command" || call.namespace) return;
  const output = result.output;
  const text = output?.format === "text" ? output.value
    : output?.format === "blocks" ? output.value[0]?.text : undefined;
  // Read the executor header only. A command can print arbitrary status-like lines.
  const header = text?.match(/^(?:Chunk ID: [^\n]+\n)?Wall time: (\d+(?:\.\d+)?) seconds\nProcess exited with code (-?\d+)\n(?:Original token count: \d+\n)?(?:Final output|Output):(?:\n|$)/);
  const exitCode = Number(header?.[2]);
  if (!Number.isSafeInteger(exitCode)) return;
  result.exitCode = exitCode;
  result.isError = exitCode !== 0;
  result.durationMs = Number(header?.[1]) * 1000;
}

// Parser

export async function readCodexSession(path: string): Promise<Session> {
  return parseCodexSession(await readJsonl(path));
}

export function parseCodexSession(records: JsonObject[]): Session {
  const metadataRecord = records.find(
    (record) => record.type === "session_meta",
  );

  const metadata = asObject(metadataRecord?.payload);

  const id = asString(metadata?.id);
  const cwd = asString(metadata?.cwd);

  if (!metadata || !id || !cwd) {
    throw new Error("Invalid Codex session metadata.");
  }
  if (metadata.history_base != null) {
    throw new Error("Codex sessions with inherited history are not supported yet.");
  }

  const events: SessionEvent[] = [];

  let turnId: string | undefined;
  const pending = new Map<string, { call: ToolCallEvent; commands?: JsonObject[] }>();

  for (const record of records) {
    const payload = asObject(record.payload);

    if (record.type === "compacted") {
      throw new Error("Compacted sessions are not supported yet.");
    }

    if (!payload) {
      if (record.type === "response_item") throw new Error("Invalid Codex response item.");
      continue;
    }

    if (record.type === "event_msg") {
      if (payload.type === "task_started") {
        turnId = asString(payload.turn_id);
      }
      if (payload.type === "item_completed" && payload.turn_id === turnId && pending.size === 1) {
        const item = asObject(payload.item);
        if (item?.type === "CommandExecution") {
          for (const entry of pending.values()) entry.commands?.push(item);
        }
      }

      continue;
    }

    if (record.type !== "response_item") continue;

    // These are not ordinary conversation messages.
    if (payload.type === "reasoning" || payload.type === "additional_tools") {
      continue;
    }

    const metadata = asObject(payload.internal_chat_message_metadata_passthrough);
    const base = {
      id: asString(payload.id) ?? randomUUID(),
      sequence: events.length,
      timestamp: asString(record.timestamp),
      turnId: asString(metadata?.turn_id) ?? turnId,
    };
    const nativeType = payload.type;
    if (nativeType === "function_call" || nativeType === "custom_tool_call" || nativeType === "local_shell_call") {
      const local = nativeType === "local_shell_call";
      const callId = asString(payload.call_id) ?? (local ? asString(payload.id) : undefined);
      const name = local ? nativeType : asString(payload.name);
      const raw = local ? asObject(payload.action)
        : asString(nativeType === "function_call" ? payload.arguments : payload.input);
      if (!callId || !name || raw === undefined || (payload.namespace != null && typeof payload.namespace !== "string")) {
        throw new Error("Invalid Codex tool call.");
      }
      const script = nativeType === "custom_tool_call" && typeof raw === "string" ? raw : undefined;
      const call: ToolCallEvent = {
        ...base, type: "tool_call", callId, name, nativeType,
        namespace: asString(payload.namespace),
        input: typeof raw !== "string" ? { format: "json", value: raw }
          : script !== undefined ? { format: "text", value: script } : parseToolInput(raw),
        shellCommand: name === "exec" && script !== undefined && payload.namespace == null ? simpleCellCommand(script) : undefined,
        nativeExtras: typeof payload.status === "string" ? { status: payload.status } : undefined,
      };
      const commands = call.shellCommand && pending.size === 0 ? [] : undefined;
      for (const entry of pending.values()) entry.commands = undefined;
      pending.set(callId, { call, commands });
      events.push(call);
      continue;
    }
    if (nativeType === "function_call_output" || nativeType === "custom_tool_call_output") {
      const callId = asString(payload.call_id);
      if (!callId || payload.output === undefined) throw new Error("Invalid Codex tool result.");
      const result: ToolResultEvent = {
        ...base, type: "tool_result", callId, nativeType,
        ...readToolOutput(payload.output, "input_text"),
      };
      const entry = pending.get(callId);
      if (entry) readShellOutcome(entry.call, result, entry.commands ?? [], cwd);
      pending.delete(callId);
      events.push(result);
      continue;
    }
    if (nativeType !== "message") {
      if (typeof nativeType !== "string") throw new Error("Invalid Codex response item type.");
      events.push({
        ...base, type: "unsupported", originalType: nativeType,
        reason: "unrecognized Codex response item",
      });
      continue;
    }

    const role = payload.role;

    if (role !== "user" && role !== "assistant") {
      continue;
    }

    if (!Array.isArray(payload.content)) {
      throw new Error("Invalid Codex message content.");
    }

    const parts: string[] = [];

    const kinds = Array.isArray(metadata?.content_item_kinds) ? metadata.content_item_kinds : [];
    for (const [index, item] of payload.content.entries()) {
      const block = asObject(item);
      const kind = asString(kinds[index]);
      if (role === "user" && kind && kind !== "unknown" && !kind.startsWith("user.")) continue;

      if (
        !block ||
        (block.type !== "input_text" && block.type !== "output_text") ||
        typeof block.text !== "string"
      ) {
        throw new Error("Unsupported Codex content block.");
      }

      const text = block.text.trimStart();
      if (role === "user" && (!kind || kind === "unknown") && (
        text.startsWith("<environment_context>") || text.startsWith("# AGENTS.md instructions for ")
      )) continue;
      parts.push(block.text);
    }

    const text = parts.join("\n");

    if (!text.trim()) continue;

    const event: MessageEvent = {
      ...base,
      type: "message",
      role,
      text,
    };

    if (payload.phase === "commentary" || payload.phase === "final_answer") {
      event.phase = payload.phase;
    }

    events.push(event);
  }

  conversationTurns(events);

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
  const { jsonl, ...result } = prepareCodexSession(session);
  await writeSessionFile(result.path, jsonl);
  return result;
}

export function prepareCodexSession(
  session: Session,
  existing?: { id: string; path: string; nextOrdinal: number },
): PreparedSession {
  const { turns, skipped } = conversationTurns(session.events);
  const report = migrationReport(skipped);

  const id = existing?.id ?? randomUUID();

  const now = new Date();
  const timestamp = now.toISOString();
  const unixTime = Math.floor(now.getTime() / 1000);

  const year = timestamp.slice(0, 4);
  const month = timestamp.slice(5, 7);
  const day = timestamp.slice(8, 10);

  const directory = join(codexHome, "sessions", year, month, day);

  const filename = `rollout-${timestamp.slice(0, 19).replaceAll(":", "-")}-${id}.jsonl`;

  const path = existing?.path ?? join(directory, filename);

  const records: JsonObject[] = existing ? [] : [
    {
      type: "session_meta",
      payload: {
        id,
        session_id: id,
        timestamp,
        cwd: session.workingDirectory,
        originator: "codex-tui",
        cli_version: getProviderVersion("codex"),
        source: "cli",
        thread_source: "user",
        model_provider: "openai",
      },
    },
  ];

  function appendAssistant(message: MessageEvent, phase: "commentary" | "final_answer") {
    const timestamp = message.timestamp;
    records.push(
      {
        ...(timestamp ? { timestamp } : {}),
        type: "response_item",
        payload: {
          type: "message", role: "assistant",
          content: [{ type: "output_text", text: message.text }],
          phase,
        },
      },
      {
        ...(timestamp ? { timestamp } : {}),
        type: "event_msg",
        payload: { type: "agent_message", message: message.text, phase },
      },
    );
  }

  for (const { prompt, items, final } of turns) {
    const turnId = randomUUID();
    const promptTime = prompt.timestamp ?? timestamp;
    records.push(
      {
        timestamp: promptTime,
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
        timestamp: promptTime,
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: prompt.text }],
        },
      },
      {
        timestamp: promptTime,
        type: "event_msg",
        payload: {
          type: "user_message",
          message: prompt.text,
          kind: "plain",
          images: [],
          local_images: [],
          text_elements: [],
        },
      },
    );
    for (const item of items) {
      if (item.type === "message") {
        appendAssistant(item, "commentary");
        continue;
      }
      for (const event of planToolBatch(item, session.provider, "codex", report)) {
        if (event.type === "message") {
          appendAssistant(event, "commentary");
          continue;
        }
        const callId = `call_${event.id}`;
        const tool = event.tool;
        const payload: JsonObject = event.type === "call" ? {
          type: "function_call", name: "exec_command", call_id: callId,
          arguments: JSON.stringify(tool.input),
        } : {
          type: "function_call_output", call_id: callId,
          output: [
            ...(tool.output.format === "blocks" ? tool.output.value.map((block) => block.text)
              : [tool.output.value]),
            `PaleSnake recorded shell metadata: ${tool.provenance}`,
          ].map((text) => ({ type: "input_text", text })),
        };
        records.push({ timestamp: event.source.timestamp ?? timestamp, type: "response_item", payload });
      }
    }
    appendAssistant(final, "final_answer");
    records.push({
      timestamp: final.timestamp ?? timestamp,
      type: "event_msg",
      payload: {
        type: "task_complete",
        turn_id: turnId,
        last_agent_message: final.text,
        completed_at: unixTime,
      },
    });
  }

  const jsonl = records
    .map((record, ordinal) =>
      JSON.stringify({
        timestamp,
        ordinal: (existing?.nextOrdinal ?? 0) + ordinal,
        ...record,
      }),
    )
    .join("\n");

  return { id, path, report, jsonl };
}
