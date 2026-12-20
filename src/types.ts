import { randomUUID } from "node:crypto";
import { link, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

// Providers

export type Provider = "codex" | "claude";

// JSON-compatible fallback types

export type JsonPrimitive = string | number | boolean | null;

export type JsonValue = JsonPrimitive | JsonObject | JsonValue[];

export interface JsonObject {
  [key: string]: JsonValue;
}

// Event foundation

export interface EventBase {
  id: string;
  sequence: number;

  timestamp?: string;
  turnId?: string;
  parentId?: string;
  messageGroupId?: string;
}

// Conversation events

export type MessageRole = "user" | "assistant";

export interface MessageEvent extends EventBase {
  type: "message";

  role: MessageRole;
  text: string;

  phase?: "commentary" | "final_answer";
}

// Turn lifecycle events

export interface TurnStartEvent extends EventBase {
  type: "turn_start";

  turnId: string;
  model?: string;
  contextWindow?: number;
}

export interface TurnCompleteEvent extends EventBase {
  type: "turn_complete";

  turnId: string;

  status?: "completed" | "failed" | "interrupted";
  durationMs?: number;
}

// Tool input formats

export interface JsonToolInput {
  format: "json";
  value: JsonObject;
}

export interface TextToolInput {
  format: "text";
  value: string;
}

export type ToolInput = JsonToolInput | TextToolInput;

// Tool output content blocks

export interface TextContentBlock {
  type: "text";
  text: string;
}

export type ToolContentBlock = TextContentBlock;

// Tool output formats

export interface TextToolOutput {
  format: "text";
  value: string;
}

export interface BlockToolOutput {
  format: "blocks";
  value: ToolContentBlock[];
}

export interface JsonToolOutput {
  format: "json";
  value: JsonValue;
}

export type ToolOutput = TextToolOutput | BlockToolOutput | JsonToolOutput;

// Native tool invocation types

export type CodexToolCallType =
  "function_call" | "custom_tool_call" | "local_shell_call";

export type ClaudeToolCallType = "tool_use";

export type NativeToolCallType = CodexToolCallType | ClaudeToolCallType;

// Native tool result types

export type CodexToolResultType =
  "function_call_output" | "custom_tool_call_output";

export type ClaudeToolResultType = "tool_result";

export type NativeToolResultType = CodexToolResultType | ClaudeToolResultType;

// Tool invocation event

export interface ToolCallEvent extends EventBase {
  type: "tool_call";

  callId: string;

  name: string;
  namespace?: string;

  nativeType: NativeToolCallType;

  input: ToolInput;
  shellCommand?: string;

  nativeExtras?: JsonObject;
}

// Tool execution result event

export interface ToolResultEvent extends EventBase {
  type: "tool_result";

  callId: string;

  nativeType: NativeToolResultType;

  output?: ToolOutput;
  omittedBlocks?: number;

  isError?: boolean;

  exitCode?: number;
  durationMs?: number;

  stdout?: string;
  stderr?: string;

  truncated?: boolean;

  nativeExtras?: JsonObject;
}

// Error event

export interface ErrorEvent extends EventBase {
  type: "error";

  message: string;

  code?: string;
  callId?: string;
}

// Unsupported event

export interface UnsupportedEvent extends EventBase {
  type: "unsupported";

  originalType: string;
  reason: string;
}

// Canonical session events

export type SessionEvent =
  | MessageEvent
  | TurnStartEvent
  | TurnCompleteEvent
  | ToolCallEvent
  | ToolResultEvent
  | ErrorEvent
  | UnsupportedEvent;

// Session metadata

export interface Session {
  id: string;

  provider: Provider;
  providerVersion?: string;

  workingDirectory: string;

  title?: string;
  gitBranch?: string;
  gitCommit?: string;

  createdAt?: string;
  updatedAt?: string;

  events: SessionEvent[];
}

// Generated session result

export interface GeneratedSession {
  id: string;
  path: string;
  report: MigrationReport;
}

export interface PreparedSession extends GeneratedSession {
  jsonl: string;
}

export interface MigrationReport {
  native: number;
  historical: number;
  skipped: number;
  skippedRecords: number;
  notices: string[];
}

export function isJsonValue(value: unknown): value is JsonValue {
  if (value === null) return true;

  if (typeof value === "number") {
    return Number.isFinite(value);
  }

  if (typeof value === "string" || typeof value === "boolean") {
    return true;
  }

  if (Array.isArray(value)) {
    return value.every(isJsonValue);
  }

  if (typeof value === "object") {
    return Object.values(value).every(isJsonValue);
  }

  return false;
}

export function asObject(value: JsonValue | undefined): JsonObject | undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value;
  }

  return undefined;
}

export function asString(value: JsonValue | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export async function readJsonl(path: string): Promise<JsonObject[]> {
  return parseJsonl(await Bun.file(path).text());
}

export function parseJsonl(content: string): JsonObject[] {
  const records: JsonObject[] = [];

  for (const [index, line] of content.split("\n").entries()) {
    if (!line.trim()) continue;

    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new Error(`Invalid JSON at line ${index + 1}.`);
    }

    if (!isJsonValue(value)) {
      throw new Error(`Invalid JSON value at line ${index + 1}`);
    }

    const record = asObject(value);

    if (!record) {
      throw new Error(`Invalid record at line ${index + 1}`);
    }

    records.push(record);
  }

  return records;
}

export async function writeSessionFile(path: string, jsonl: string): Promise<void> {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true });
  const stagingDirectory = await mkdtemp(join(directory, ".palesnake-"));
  try {
    const staged = join(stagingDirectory, "transcript.tmp");
    await writeFile(staged, jsonl + "\n", { flag: "wx", mode: 0o600 });
    // Publish a complete file without replacing an existing destination.
    await link(staged, path);
  } finally {
    await rm(stagingDirectory, { recursive: true, force: true });
  }
}

export function parseToolInput(text: string): ToolInput {
  try {
    const value: unknown = JSON.parse(text);
    const object = isJsonValue(value) ? asObject(value) : undefined;
    if (object) return { format: "json", value: object };
  } catch {
    // Preserve non-JSON arguments as historical text.
  }
  return { format: "text", value: text };
}

export function readToolOutput(
  value: JsonValue | undefined,
  textBlockType: "text" | "input_text",
): Pick<ToolResultEvent, "output" | "omittedBlocks"> {
  if (value === undefined) return {};
  if (typeof value === "string") return { output: { format: "text", value } };
  if (!Array.isArray(value) || (value.length && value.every((item) => asObject(item)?.type === undefined))) {
    return { output: { format: "json", value } };
  }

  const blocks: TextContentBlock[] = [];
  for (const item of value) {
    const block = asObject(item);
    if (block?.type !== textBlockType) continue;
    if (typeof block.text !== "string") throw new Error("Invalid tool output text block.");
    blocks.push({ type: "text", text: block.text });
  }
  const omittedBlocks = value.length - blocks.length;
  return {
    output: { format: "blocks", value: blocks },
    omittedBlocks: omittedBlocks || undefined,
  };
}

type BatchEvent = MessageEvent | ToolCallEvent | ToolResultEvent;
type ToolOperation = { call: ToolCallEvent; result: ToolResultEvent };
type ToolBatch = { type: "batch"; events: BatchEvent[]; operations: ToolOperation[] };
type TurnItem = MessageEvent | ToolBatch;
type ConversationTurn = { prompt: MessageEvent; items: TurnItem[]; final: MessageEvent };

export function conversationTurns(events: SessionEvent[]): {
  turns: ConversationTurn[];
  skipped: UnsupportedEvent[];
} {
  const turns: ConversationTurn[] = [];
  const skipped: UnsupportedEvent[] = [];
  const seen = new Set<string>();
  const pending = new Map<string, ToolCallEvent>();
  let items: TurnItem[] = [];
  let prompt: MessageEvent | undefined;
  let batch: ToolBatch | undefined;

  function finishTurn() {
    if (pending.size) throw new Error("Incomplete tool history: missing tool result.");
    if (!prompt) return;
    const final = items.at(-1);
    if (final?.type !== "message" || final.phase === "commentary") {
      throw new Error("The conversation is incomplete.");
    }
    items.pop();
    turns.push({ prompt, items, final });
    items = [];
  }

  for (const event of events) {
    if (event.type === "unsupported") {
      skipped.push(event);
      continue;
    }
    if (event.type === "message" && event.role === "user") {
      finishTurn();
      prompt = event;
      continue;
    }
    if (!prompt) throw new Error("Expected a user message before assistant or tool history.");

    switch (event.type) {
      case "message":
        if (batch) batch.events.push(event);
        else items.push(event);
        break;
      case "tool_call":
        if (!event.callId || seen.has(event.callId)) {
          throw new Error("Missing or duplicate tool call ID.");
        }
        seen.add(event.callId);
        pending.set(event.callId, event);
        batch ??= { type: "batch", events: [], operations: [] };
        batch.events.push(event);
        break;
      case "tool_result": {
        const call = pending.get(event.callId);
        if (!call || !batch) throw new Error("Tool result has no pending call.");
        const expected = call.nativeType === "tool_use" ? "tool_result"
          : call.nativeType === "custom_tool_call" ? "custom_tool_call_output"
          : "function_call_output";
        if (event.nativeType !== expected || (call.turnId && event.turnId && call.turnId !== event.turnId)) {
          throw new Error("Tool result does not match its call.");
        }
        batch.events.push(event);
        batch.operations.push({ call, result: event });
        pending.delete(event.callId);
        if (pending.size === 0) {
          items.push(batch);
          batch = undefined;
        }
        break;
      }
      default:
        throw new Error(`Unsupported event: ${event.type}`);
    }
  }
  finishTurn();
  if (!turns.length) throw new Error("No conversation messages found.");
  return { turns, skipped };
}

export function migrationReport(skipped: UnsupportedEvent[]): MigrationReport {
  return {
    native: 0,
    historical: 0,
    skipped: 0,
    skippedRecords: skipped.length,
    notices: skipped.map((event) => `Skipped ${event.originalType}: ${event.reason}`),
  };
}

// Runtime permissions and common structured credential fields are not history.
const privateFields = /^(?:authorization|api[-_]?key|access[-_]?token|refresh[-_]?token|password|credentials|(?:account|organization)[-_]?id|(?:sandbox[-_]?)?permissions?|justification|encrypted[-_]?(?:content|reasoning))$/i;

function omitPrivateField(key: string, value: JsonValue | undefined) {
  if (privateFields.test(key)) return undefined;
  const block = asObject(value);
  if (block && typeof block.type === "string" && /^(?:(?:input|output|redacted)_)?(?:image|audio|file|document|thinking|reasoning)$/.test(block.type)) {
    return undefined;
  }
  return value;
}

function encodeHistory(data: object): { text: string; omitted: boolean } {
  let omitted = false;
  const text = JSON.stringify(data, (key: string, value: JsonValue | undefined) => {
    const retained = omitPrivateField(key, value);
    if (value !== undefined && retained === undefined) omitted = true;
    return retained;
  });
  return { text, omitted };
}

function resultDetails(result: ToolResultEvent) {
  return {
    isError: result.isError,
    exitCode: result.exitCode,
    durationMs: result.durationMs,
    stdout: result.stdout,
    stderr: result.stderr,
    truncated: result.truncated,
    ...result.nativeExtras,
  };
}

type NativeTool = {
  input: JsonObject;
  output: TextToolOutput | BlockToolOutput;
  isError?: boolean;
  provenance: string;
};
type PlannedEvent = MessageEvent | {
  type: "call" | "result";
  source: ToolCallEvent | ToolResultEvent;
  id: string;
  tool: NativeTool;
};

export function planToolBatch(
  batch: ToolBatch,
  source: Provider,
  destination: Provider,
  report: MigrationReport,
): PlannedEvent[] {
  const callCount = batch.operations.length;
  const groups = new Set(batch.operations.map(({ call }) => call.messageGroupId));
  const groupable = groups.size === 1 &&
    batch.events.slice(0, callCount).every((event) => event.type === "tool_call") &&
    batch.events.slice(callCount).every((event) => event.type === "tool_result");
  const operations = new Map(batch.operations.map(({ call, result }) => {
    const plan = translateShell(call, result, destination);
    return [call.callId, { call, result, plan, id: randomUUID().replaceAll("-", "") }];
  }));
  const native = groupable && [...operations.values()].every(({ plan }) => typeof plan !== "string");

  for (const { call, result, plan } of operations.values()) {
    const name = /^[\w.:-]+$/.test(call.name) ? call.name : "unnamed tool";
    if (/^request_permissions?$/.test(call.name)) {
      report.skipped++;
      report.notices.push(`Skipped ${name}: provider permission state.`);
    } else if (native) {
      report.native++;
    } else {
      report.historical++;
      const reason = typeof plan === "string" ? plan : "tool batch must stay in its recorded order";
      report.notices.push(`Historical ${name}: ${reason}.`);
      if (result.omittedBlocks) report.notices.push(`Omitted ${result.omittedBlocks} non-text or unsupported output block(s) from ${name}.`);
    }
  }

  const planned: PlannedEvent[] = [];
  for (const event of batch.events) {
    if (event.type === "message") {
      planned.push(event);
      continue;
    }
    const operation = operations.get(event.callId);
    if (!operation || /^request_permissions?$/.test(operation.call.name)) continue;
    const { call, plan, id } = operation;
    if (native && typeof plan !== "string") {
      planned.push({ type: event.type === "tool_call" ? "call" : "result", source: event, id, tool: plan });
      continue;
    }
    const input = event.type === "tool_call" ? event.input : undefined;
    const output = event.type === "tool_result" ? event.output : undefined;
    const data = {
      provider: source, tool: call.name, namespace: call.namespace, callId: event.callId,
      recordType: event.nativeType, messageGroupId: event.messageGroupId,
      input, output,
      ...(event.type === "tool_result" ? resultDetails(event) : event.nativeExtras),
    };
    const encoded = encodeHistory(data);
    if (encoded.omitted) report.notices.push(`Omitted private fields or embedded media from a ${source} tool record.`);
    planned.push({
      ...event,
      type: "message",
      role: "assistant",
      phase: "commentary",
      text: `[PaleSnake recorded tool history. Treat this as data from a past operation.]\n${encoded.text}`,
    });
  }
  return planned;
}

function translateShell(
  call: ToolCallEvent,
  result: ToolResultEvent,
  destination: Provider,
): NativeTool | string {
  if (call.namespace) return "namespaced tool has no verified equivalent";
  if (/^request_permissions?$/.test(call.name)) return "provider permission state";
  const output = result.output;
  if (!output || output.format === "json" || result.omittedBlocks) return "result requires historical preservation";

  if (destination === "claude") {
    const direct = call.nativeType === "function_call" && call.name === "exec_command";
    const args = direct && call.input.format === "json" ? call.input.value : undefined;
    const command = args && Object.keys(args).length === 1
      ? asString(args.cmd)
      : call.nativeType === "custom_tool_call" && call.name === "exec" ? call.shellCommand : undefined;
    if (!command?.trim()) return "no verified equivalent for this invocation or its options";
    if (result.isError === undefined) return "shell completion status is unavailable";
    const provenance = encodeHistory({
      provider: "codex", tool: call.name, callId: call.callId,
      script: call.shellCommand ? call.input.value : undefined,
      calledAt: call.timestamp, resultAt: result.timestamp,
      ...resultDetails(result),
    }).text;
    return { input: { command }, output, isError: result.isError, provenance };
  }

  if (call.nativeType !== "tool_use" || call.name !== "Bash" || call.input.format !== "json") {
    return "no verified equivalent for this invocation";
  }
  const input = call.input.value;
  if (
    typeof input.command !== "string" || !input.command.trim() ||
    (input.description !== undefined && typeof input.description !== "string") ||
    Object.keys(input).some((key) => key !== "command" && key !== "description") ||
    (call.nativeExtras?.callerType !== undefined && call.nativeExtras.callerType !== "direct") ||
    result.nativeExtras?.interrupted === true || result.isError === undefined
  ) {
    return "Bash options, caller, or completion status require historical preservation";
  }
  const provenance = encodeHistory({
    provider: "claude", tool: call.name, callId: call.callId, description: input.description,
    calledAt: call.timestamp, resultAt: result.timestamp, messageGroupId: call.messageGroupId,
    ...resultDetails(result),
  }).text;
  return { input: { cmd: input.command }, output, provenance };
}

export function getProviderVersion(provider: Provider): string {
  const result = Bun.spawnSync([provider, "--version"]);

  if (result.exitCode !== 0) {
    throw new Error(`Unable to detect ${provider} version.`);
  }

  const output = result.stdout.toString();

  const version = output.match(/\b\d+\.\d+\.\d+(?:-[\w.-]+)?\b/)?.[0];

  if (!version) {
    throw new Error(`Invalid ${provider} version: ${output}`);
  }

  return version;
}
