import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { realpath } from "node:fs/promises";

import {
  readJsonl,
  writeSessionFile,
  asObject,
  asString,
  conversationTurns,
  migrationReport,
  planToolBatch,
  readToolOutput,
  getProviderVersion,
} from "../types";

import type {
  Session,
  SessionEvent,
  GeneratedSession,
  PreparedSession,
  JsonObject,
} from "../types";

export const claudeHome = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");

export function claudeProjectDirectory(cwd: string): string {
  return join(claudeHome, "projects", cwd.replace(/[^a-zA-Z0-9-]/g, "-"));
}

export function isClaudeMessage(record: JsonObject): boolean {
  return !record.isSidechain && typeof record.uuid === "string" &&
    (record.type === "user" || record.type === "assistant");
}

export function isClaudePrompt(record: JsonObject): boolean {
  const content = asObject(record.message)?.content;
  const sdkPrompt = record.promptSource === "sdk" && record.turnOrigin === "sdk";
  return isClaudeMessage(record) && record.type === "user" && !record.isMeta &&
    record.rowSource !== "harness" && (record.rowSource !== "local" || sdkPrompt) &&
    !(Array.isArray(content) && content.some((block) => asObject(block)?.type === "tool_result"));
}

// Parser

export async function readClaudeSession(path: string): Promise<Session> {
  return parseClaudeSession(await readJsonl(path));
}

export function parseClaudeSession(records: JsonObject[]): Session {
  const nodes = new Map<string, JsonObject>();

  for (const record of records) {
    const uuid = asString(record.uuid);

    if (uuid) {
      if (nodes.has(uuid)) throw new Error("Duplicate Claude message identifier.");
      nodes.set(uuid, record);
    }
  }

  const leaf = [...records]
    .reverse()
    .find(isClaudeMessage);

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

    const sdkPrompt = record.type === "user" &&
      record.promptSource === "sdk" && record.turnOrigin === "sdk";
    if (
      record.isMeta ||
      record.rowSource === "harness" ||
      (record.rowSource === "local" && !sdkPrompt)
    ) {
      continue;
    }

    const message = asObject(record.message);
    const content = message?.content;

    const uuid = asString(record.uuid) ?? randomUUID();
    const base = {
      timestamp: asString(record.timestamp),
      parentId: asString(record.parentUuid),
      turnId: asString(record.turnPromptId),
      messageGroupId: asString(message?.id) ?? uuid,
    };
    const role = record.type;
    if (message?.role !== undefined && message.role !== role) {
      throw new Error("Claude message role does not match its record.");
    }
    let blockIndex = 0;
    const eventBase = () => ({
      ...base,
      id: blockIndex === 0 ? uuid : `${uuid}:${blockIndex}`,
      sequence: events.length,
    });
    let text = "";
    function flushText() {
      if (text.trim()) {
        const previous = events.at(-1);
        if (
          previous?.type === "message" && previous.role === "assistant" &&
          role === "assistant" && previous.messageGroupId === base.messageGroupId
        ) {
          previous.text += "\n" + text;
        } else {
          events.push({
            ...eventBase(),
            type: "message",
            role,
            text,
            phase: role === "assistant" && message?.stop_reason === "tool_use" ? "commentary" : undefined,
          });
        }
        blockIndex++;
      }
      text = "";
    }

    if (typeof content === "string") {
      text = content;
    } else if (Array.isArray(content)) {
      const resultCount = content.filter((item) => asObject(item)?.type === "tool_result").length;
      for (const item of content) {
        const block = asObject(item);

        if (!block) {
          throw new Error("Invalid Claude content block.");
        }

        if (block.type === "thinking" || block.type === "redacted_thinking") {
          continue;
        }

        if (block.type === "text") {
          if (typeof block.text !== "string") throw new Error("Invalid Claude text block.");
          text += block.text;
          continue;
        }
        flushText();
        const event = eventBase();
        blockIndex++;
        if (block.type === "tool_use") {
          const callId = asString(block.id);
          const name = asString(block.name);
          const input = asObject(block.input);
          const caller = asString(asObject(block.caller)?.type);
          if (role !== "assistant" || !callId || !name || !input || (block.caller != null && !caller)) {
            throw new Error("Invalid Claude tool call.");
          }
          events.push({
            ...event, type: "tool_call", nativeType: "tool_use", callId, name,
            input: { format: "json", value: input },
            nativeExtras: caller ? { callerType: caller } : undefined,
          });
        } else if (block.type === "tool_result") {
          const callId = asString(block.tool_use_id);
          if (role !== "user" || !callId || (block.is_error !== undefined && typeof block.is_error !== "boolean")) {
            throw new Error("Invalid Claude tool result.");
          }
          const details = resultCount === 1 ? asObject(record.toolUseResult) : undefined;
          const interrupted = details?.interrupted;
          events.push({
            ...event, type: "tool_result", nativeType: "tool_result", callId,
            ...readToolOutput(block.content, "text"),
            isError: block.is_error,
            exitCode: typeof details?.exitCode === "number" && Number.isSafeInteger(details.exitCode) ? details.exitCode : undefined,
            stdout: asString(details?.stdout),
            stderr: asString(details?.stderr),
            nativeExtras: typeof interrupted === "boolean" ? { interrupted } : undefined,
          });
        } else {
          if (typeof block.type !== "string") throw new Error("Invalid Claude content block type.");
          events.push({
            ...event, type: "unsupported", originalType: block.type,
            reason: "unrecognized or non-text Claude content block",
          });
        }
      }
    } else {
      throw new Error("Invalid Claude message content.");
    }

    flushText();
  }

  conversationTurns(events);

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
  const { jsonl, ...result } = await prepareClaudeSession(session);
  await writeSessionFile(result.path, jsonl);
  return result;
}

export async function prepareClaudeSession(
  session: Session,
  existing?: { id: string; path: string; leaf: string; promptIndex: number; version?: string },
): Promise<PreparedSession> {
  const { turns, skipped } = conversationTurns(session.events);
  const report = migrationReport(skipped);

  const id = existing?.id ?? randomUUID();
  const version = existing?.version ?? getProviderVersion("claude");
  const timestamp = new Date().toISOString();

  const cwd = await realpath(session.workingDirectory);

  const path = existing?.path ?? join(claudeProjectDirectory(cwd), `${id}.jsonl`);

  const common = {
    isSidechain: false,
    userType: "external",
    entrypoint: "cli",
    cwd,
    sessionId: id,
    version,
    timestamp,
  };

  const records: JsonObject[] = existing ? [] : [
    {
      type: "mode",
      mode: "normal",
      sessionId: id,
    },
  ];

  let parentUuid: string | null = existing?.leaf ?? null;
  let promptIndex = existing?.promptIndex ?? 0;
  let lastPrompt = "";

  function appendAssistant(
    content: JsonObject[],
    stopReason: "tool_use" | "end_turn" | null,
    timestamp: string | undefined,
  ) {
    const uuid = randomUUID();
    records.push({
      ...common,
      timestamp: timestamp ?? common.timestamp,
      type: "assistant",
      uuid,
      parentUuid,
      session_id: id,
      message: {
        id: `msg_${randomUUID().replaceAll("-", "")}`,
        type: "message",
        role: "assistant",
        model: "claude-opus-5-5",
        content,
        stop_reason: stopReason,
        stop_sequence: null,
      },
    });
    parentUuid = uuid;
    return uuid;
  }

  for (const { prompt, items, final } of turns) {
    const uuid = randomUUID();
    const promptId = randomUUID();
    promptIndex++;
    lastPrompt = prompt.text;

    records.push({
      ...common,
      timestamp: prompt.timestamp ?? timestamp,
      type: "user",
      uuid,
      parentUuid,
      promptId,
      message: {
        role: "user",
        content: prompt.text,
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
    parentUuid = uuid;
    for (const item of items) {
      if (item.type === "message") {
        appendAssistant([{ type: "text", text: item.text }], null, item.timestamp);
        continue;
      }
      const planned = planToolBatch(item, session.provider, "claude", report);
      const calls: JsonObject[] = [];
      const results: JsonObject[] = [];
      let callTime: string | undefined;
      let resultTime: string | undefined;
      for (const event of planned) {
        if (event.type === "message") {
          appendAssistant([{ type: "text", text: event.text }], null, event.timestamp);
          continue;
        }
        const toolId = `toolu_${event.id}`;
        if (event.type === "call") {
          callTime ??= event.source.timestamp;
          calls.push({ type: "tool_use", id: toolId, name: "Bash", input: event.tool.input });
          continue;
        }
        resultTime ??= event.source.timestamp;
        const output = event.tool.output;
        const content = output.format === "blocks" ? output.value.map((block) => ({ ...block }))
          : [{ type: "text", text: output.value }];
        content.push({ type: "text", text: `PaleSnake recorded shell metadata: ${event.tool.provenance}` });
        const isError = event.tool.isError;
        if (isError === undefined) throw new Error("Missing status for native Claude tool result.");
        results.push({ type: "tool_result", tool_use_id: toolId, content, is_error: isError });
      }
      if (!calls.length) continue;
      const assistantUuid = appendAssistant(calls, "tool_use", callTime);
      const resultUuid = randomUUID();
      records.push({
        ...common, timestamp: resultTime ?? timestamp, type: "user", uuid: resultUuid,
        parentUuid: assistantUuid, sourceToolAssistantUUID: assistantUuid,
        message: { role: "user", content: results },
      });
      parentUuid = resultUuid;
    }
    appendAssistant([{ type: "text", text: final.text }], "end_turn", final.timestamp);
  }

  records.push({
    type: "last-prompt",
    lastPrompt,
    leafUuid: parentUuid,
    sessionId: id,
  });
  if (!existing && session.title) {
    records.push({ type: "custom-title", customTitle: session.title, sessionId: id });
  }

  const jsonl = records.map((record) => JSON.stringify(record)).join("\n");

  return { id, path, report, jsonl };
}
