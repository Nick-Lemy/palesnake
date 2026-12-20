import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  parseJsonl,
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
  return (await readCodexHistory(path)).session;
}

export async function readCodexHistory(path: string, bytes?: Buffer) {
  const records = parseJsonl((bytes ?? await readFile(path)).toString("utf8"));
  const lineage = createHash("sha256");
  const visited = new Set([await realpath(path)]);

  async function inherited(local: JsonObject[]): Promise<JsonObject[]> {
    const meta = local.find((record) => record.type === "session_meta");
    const reference = asObject(meta?.payload)?.history_base;
    if (reference == null) return [];
    const base = asObject(reference);
    const id = asString(base?.thread_id);
    const ordinal = base?.end_ordinal_exclusive;
    const offset = base?.end_byte_offset;
    if (!id || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id) ||
        typeof ordinal !== "number" || !Number.isSafeInteger(ordinal) || ordinal < 0 || ordinal !== meta?.ordinal ||
        typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) {
      throw new Error("Invalid Codex inherited history boundary.");
    }
    if (offset === 0 && ordinal === 0) return [];

    const matches = new Map<string, Buffer>();
    for (const folder of ["sessions", "archived_sessions"]) {
      const cwd = join(codexHome, folder);
      if (!existsSync(cwd)) continue;
      const files = new Bun.Glob(`**/rollout-*-${id}.jsonl{,.zst}`);
      for await (const candidate of files.scan({ cwd, absolute: true })) {
        const canonical = await realpath(candidate);
        if (visited.has(canonical)) continue;
        const raw = await readFile(candidate);
        const data = candidate.endsWith(".zst") ? Buffer.from(await Bun.zstdDecompress(raw)) : raw;
        if (offset > data.length || data[offset - 1] !== 10) continue;
        const prefix = data.subarray(0, offset);
        const hash = createHash("sha256").update(prefix).digest("hex");
        matches.set(hash, prefix);
      }
    }
    const match = matches.entries().next().value;
    if (!match || matches.size !== 1) throw new Error("Could not find a unique Codex rollout for inherited history.");
    const [hash, prefix] = match;
    const prior = parseJsonl(prefix.toString("utf8"));
    if (prior.at(-1)?.ordinal !== ordinal - 1) throw new Error("Invalid Codex inherited history cutoff.");
    if (visited.has(hash)) throw new Error("Codex inherited history contains a cycle.");
    visited.add(hash);
    lineage.update(hash);
    return [...await inherited(prior), ...prior.filter((record) => record.type !== "session_meta")];
  }

  const prior = await inherited(records);
  const meta = records.find((record) => record.type === "session_meta");
  const session = parseCodexSession(meta ? [meta, ...prior, ...records.filter((record) => record !== meta)] : records);
  return { session, records, lineage: visited.size > 1 ? lineage.digest("hex") : undefined };
}

function parseCodexSession(records: JsonObject[]): Session {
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
  const pending = new Map<string, { call: ToolCallEvent; commands?: JsonObject[] }>();
  let prompt: MessageEvent | undefined;
  let lastReply: SessionEvent | undefined;

  function closeUnansweredTurn(text: string, timestamp: string | undefined) {
    if (!prompt || (lastReply?.type === "message" && lastReply.phase !== "commentary")) return;
    const marker: MessageEvent = {
      id: randomUUID(), sequence: events.length, timestamp, turnId: prompt.turnId,
      type: "message", role: "assistant", phase: "final_answer", text,
    };
    events.push(marker);
    lastReply = marker;
  }

  for (const record of records) {
    const payload = asObject(record.payload);

    if (record.type === "compacted") {
      if (!Array.isArray(payload?.replacement_history)) throw new Error("Compacted sessions require a valid Codex history snapshot.");
      events.push({
        id: randomUUID(), sequence: events.length, type: "unsupported", originalType: "compaction snapshot",
        reason: "the original conversation records are used",
      });
      continue;
    }

    if (!payload) {
      if (record.type === "response_item") throw new Error("Invalid Codex response item.");
      continue;
    }

    if (record.type === "event_msg") {
      if (payload.type === "task_started") {
        turnId = asString(payload.turn_id);
      }
      if (payload.type === "task_complete" && prompt?.turnId && prompt.turnId === payload.turn_id && pending.size === 0) {
        closeUnansweredTurn(asString(payload.last_agent_message)?.trim() || "[Codex completed this turn without a final reply.]",
          asString(record.timestamp));
      }
      if (payload.type === "turn_aborted" && prompt?.turnId && prompt.turnId === (payload.turn_id ?? turnId)) {
        for (const [id, entry] of pending) {
          if (entry.call.turnId !== prompt.turnId) continue;
          const index = events.indexOf(entry.call);
          if (index >= 0) events[index] = {
            id: entry.call.id, sequence: entry.call.sequence, type: "unsupported", originalType: entry.call.nativeType,
            reason: "the interrupted Codex call has no result",
          };
          pending.delete(id);
        }
        closeUnansweredTurn("[Codex interrupted this turn.]", asString(record.timestamp));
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
      lastReply = call;
      continue;
    }
    if (nativeType === "function_call_output" || nativeType === "custom_tool_call_output") {
      const callId = asString(payload.call_id);
      if (!callId && typeof payload.name === "string" && payload.output !== undefined) {
        events.push({ ...base, type: "unsupported", originalType: nativeType, reason: "no Codex call ID" });
        continue;
      }
      if (!callId || payload.output === undefined) throw new Error("Invalid Codex tool result.");
      const result: ToolResultEvent = {
        ...base, type: "tool_result", callId, nativeType,
        ...readToolOutput(payload.output, "input_text"),
      };
      const entry = pending.get(callId);
      if (entry) readShellOutcome(entry.call, result, entry.commands ?? [], cwd);
      pending.delete(callId);
      events.push(result);
      lastReply = result;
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
    const omitted: string[] = [];

    const kinds = Array.isArray(metadata?.content_item_kinds) ? metadata.content_item_kinds : [];
    for (const [index, item] of payload.content.entries()) {
      const block = asObject(item);
      const kind = asString(kinds[index]);
      if (role === "user" && kind && kind !== "unknown" && !kind.startsWith("user.")) continue;

      if (!block || typeof block.type !== "string") throw new Error("Invalid Codex content block.");
      if (block.type !== "input_text" && block.type !== "output_text") {
        omitted.push(block.type);
        parts.push("[Codex message attachment omitted]");
        continue;
      }
      if (typeof block.text !== "string") throw new Error("Invalid Codex text block.");

      const text = block.text.trimStart();
      if (role === "user" && (!kind || kind === "unknown") && (
        text.startsWith("<environment_context>") || text.startsWith("# AGENTS.md instructions for ")
      )) continue;
      parts.push(block.text);
    }

    const text = parts.join("\n");

    if (!text.trim()) continue;

    if (role === "user" && base.turnId && base.turnId === prompt?.turnId && pending.size === 0) {
      closeUnansweredTurn("[The user sent another message before Codex gave a final reply.]", base.timestamp);
    }
    const event: MessageEvent = {
      ...base,
      sequence: events.length,
      type: "message",
      role,
      text,
    };

    if (payload.phase === "commentary" || payload.phase === "final_answer") {
      event.phase = payload.phase;
    }

    events.push(event);
    for (const originalType of omitted) events.push({
      ...base, id: randomUUID(), sequence: events.length, type: "unsupported", originalType,
      reason: "Codex message attachment or unsupported content",
    });
    if (role === "user") {
      prompt = event;
      lastReply = undefined;
    } else {
      lastReply = event;
    }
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
