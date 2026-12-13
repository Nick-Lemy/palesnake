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

  nativeExtras?: JsonObject;
}

// Tool execution result event

export interface ToolResultEvent extends EventBase {
  type: "tool_result";

  callId: string;

  nativeType: NativeToolResultType;

  output: ToolOutput;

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

  raw: JsonObject;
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
  const content = await Bun.file(path).text();
  const records: JsonObject[] = [];

  for (const [index, line] of content.split("\n").entries()) {
    if (!line.trim()) continue;

    const value: unknown = JSON.parse(line);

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

export function validateTextEvents(events: SessionEvent[]): MessageEvent[] {
  const messages: MessageEvent[] = [];

  for (const event of events) {
    if (event.type !== "message") {
      throw new Error(`Unsupported event: ${event.type}`);
    }

    messages.push(event);
  }

  if (messages.length === 0) {
    throw new Error("No conversation messages found.");
  }

  for (const [index, message] of messages.entries()) {
    const expectedRole = index % 2 === 0 ? "user" : "assistant";

    if (message.role !== expectedRole) {
      throw new Error(`Expected ${expectedRole} message at position ${index}`);
    }
  }

  if (messages.at(-1)?.role !== "assistant") {
    throw new Error("The conversation is incomplete.");
  }

  return messages;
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
