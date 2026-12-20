import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { mkdir, open, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

import { claudeProjectDirectory, isClaudeMessage, isClaudePrompt, parseClaudeSession, prepareClaudeSession } from "./providers/claude";
import { codexHome, readCodexHistory, prepareCodexSession } from "./providers/codex";
import { asObject, asString, conversationTurns, isJsonValue, parseJsonl, writeSessionFile } from "./types";
import type { GeneratedSession, JsonObject, JsonValue, PreparedSession, Provider } from "./types";

export interface Conversation {
  provider: Provider;
  id: string;
  path: string;
  title: string;
  modified: number;
}

interface Checkpoint {
  id: string;
  path: string;
  size: number;
  digest: string;
  turns: number;
  lineage?: string;
}

interface Pair {
  codex: Checkpoint;
  claude: Checkpoint;
}

interface PendingSync {
  pair: Pair;
  destination: Provider;
  before: Checkpoint | null;
}

interface SyncState {
  pairs: Pair[];
  pending?: PendingSync;
}

export type SyncResult = {
  action: "created" | "updated" | "unchanged";
  provider: Provider;
  session: GeneratedSession;
};

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

async function optionalFile(path: string): Promise<Buffer | undefined> {
  try {
    return await readFile(path);
  } catch (error) {
    if (!missing(error)) throw error;
  }
}

async function* scanRows(path: string): AsyncGenerator<JsonObject> {
  const input = createReadStream(path);
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      try {
        const value: unknown = JSON.parse(line);
        const row = isJsonValue(value) ? asObject(value) : undefined;
        if (row) yield row;
      } catch {
        // A transcript may have an incomplete last line while it is being saved.
      }
    }
  } catch (error) {
    if (!missing(error)) throw error;
  } finally {
    lines.close();
    input.destroy();
  }
}

async function pathsIn(directory: string, pattern: string): Promise<string[]> {
  try {
    return await Array.fromAsync(new Bun.Glob(pattern).scan({ cwd: directory, absolute: true }));
  } catch (error) {
    if (missing(error)) return [];
    throw error;
  }
}

async function matchesDirectory(path: JsonValue | undefined, cwd: string): Promise<boolean> {
  if (typeof path !== "string" || !path.startsWith("/")) return false;
  if (path === cwd) return true;
  try {
    return await realpath(path) === cwd;
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
}

function titleFrom(value: JsonValue | undefined, textType: string): string | undefined {
  const text = typeof value === "string" ? value : Array.isArray(value)
    ? value.flatMap((item) => {
      const block = asObject(item);
      return block?.type === textType && typeof block.text === "string" ? [block.text] : [];
    }).join(" ")
    : "";
  return text.trim() || undefined;
}

function displayTitle(text: string): string {
  return [...text.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim()].slice(0, 100).join("") || "Untitled conversation";
}

function visiblePrompt(text: string | undefined): string | undefined {
  if (!text || /^(?:<environment_context>|# AGENTS\.md instructions for |<command-name>|<local-command|<system-reminder>)/.test(text)) {
    return undefined;
  }
  return text;
}

export async function listConversations(cwd: string): Promise<Conversation[]> {
  const titles = new Map<string, string>();
  for await (const row of scanRows(join(codexHome, "session_index.jsonl"))) {
    if (typeof row.id === "string" && typeof row.thread_name === "string") {
      titles.set(row.id, row.thread_name);
    }
  }

  const [codexPaths, claudePaths] = await Promise.all([
    pathsIn(join(codexHome, "sessions"), "**/rollout-*.jsonl"),
    pathsIn(claudeProjectDirectory(cwd), "*.jsonl"),
  ]);
  const conversations: Conversation[] = [];

  async function add(provider: Provider, id: string, path: string, title: string) {
    try {
      conversations.push({ provider, id, path, title: displayTitle(title), modified: (await stat(path)).mtimeMs });
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }

  for (const path of codexPaths) {
    let id: string | undefined;
    let prompt: string | undefined;
    for await (const row of scanRows(path)) {
      const payload = asObject(row.payload);
      if (row.type === "session_meta" && !id) {
        if (payload?.parent_thread_id != null ||
            (payload?.thread_source != null && payload.thread_source !== "user") ||
            !await matchesDirectory(payload?.cwd, cwd)) break;
        id = asString(payload?.id);
      }
      if (!id) continue;
      if (row.type === "event_msg" && payload?.type === "user_message") {
        prompt = visiblePrompt(asString(payload.message)?.trim());
      }
      if (!prompt && row.type === "response_item" && payload?.type === "message" && payload.role === "user") {
        const kinds = payload.internal_chat_message_metadata_passthrough;
        const declared = asObject(kinds)?.content_item_kinds;
        const content = Array.isArray(declared) && Array.isArray(payload.content)
          ? payload.content.filter((_, i) => {
            const kind = declared[i];
            return typeof kind !== "string" || kind === "unknown" || kind.startsWith("user.");
          })
          : payload.content;
        prompt = visiblePrompt(titleFrom(content, "input_text"));
      }
      if (prompt) break;
    }
    if (id && (prompt || titles.has(id))) await add("codex", id, path, titles.get(id) || prompt || "");
  }

  for (const path of claudePaths) {
    let id: string | undefined;
    let prompt: string | undefined;
    let custom: string | undefined;
    let generated: string | undefined;
    for await (const row of scanRows(path)) {
      if (isClaudeMessage(row) && !id) {
        if (!await matchesDirectory(row.cwd, cwd)) break;
        id = asString(row.sessionId);
      }
      if (!prompt && isClaudePrompt(row)) prompt = visiblePrompt(titleFrom(asObject(row.message)?.content, "text"));
      if (row.type === "custom-title") custom = asString(row.customTitle);
      if (row.type === "ai-title") generated = asString(row.aiTitle);
    }
    if (id && (prompt || custom || generated)) await add("claude", id, path, custom || generated || prompt || "");
  }

  conversations.sort((a, b) => b.modified - a.modified || a.path.localeCompare(b.path));
  const unique = new Map<string, Conversation>();
  for (const conversation of conversations) {
    const key = conversation.provider + ":" + conversation.id;
    if (!unique.has(key)) unique.set(key, conversation);
  }
  return [...unique.values()];
}

function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function checkpoint(id: string, path: string, bytes: Buffer, turns: number, lineage?: string): Checkpoint {
  return { id, path, turns, size: bytes.length, digest: digest(bytes), lineage };
}

function includesCheckpoint(bytes: Buffer, expected: Checkpoint): boolean {
  return bytes.length >= expected.size && digest(bytes.subarray(0, expected.size)) === expected.digest;
}

function parseCheckpoint(value: JsonValue | undefined): Checkpoint {
  const entry = asObject(value);
  if (typeof entry?.id !== "string" || typeof entry.path !== "string" || !entry.path.startsWith("/") ||
      typeof entry.size !== "number" || !Number.isSafeInteger(entry.size) || entry.size <= 0 ||
      typeof entry.turns !== "number" || !Number.isSafeInteger(entry.turns) || entry.turns <= 0 ||
      typeof entry.digest !== "string" || !/^[0-9a-f]{64}$/.test(entry.digest) ||
      (entry.lineage !== undefined && (typeof entry.lineage !== "string" || !/^[0-9a-f]{64}$/.test(entry.lineage)))) {
    throw new Error("Invalid PaleSnake sync checkpoint.");
  }
  return { id: entry.id, path: entry.path, size: entry.size, turns: entry.turns, digest: entry.digest, lineage: entry.lineage };
}

function parsePair(value: JsonValue | undefined): Pair {
  const entry = asObject(value);
  return { codex: parseCheckpoint(entry?.codex), claude: parseCheckpoint(entry?.claude) };
}

async function readState(path: string): Promise<SyncState> {
  const bytes = await optionalFile(path);
  if (!bytes) return { pairs: [] };
  const value: unknown = JSON.parse(bytes.toString());
  const entry = isJsonValue(value) ? asObject(value) : undefined;
  if (!Array.isArray(entry?.pairs)) throw new Error("Invalid PaleSnake sync state.");
  const pairs = entry.pairs.map(parsePair);
  if (entry.pending === undefined) return { pairs };
  const pending = asObject(entry.pending);
  if (pending?.destination !== "codex" && pending?.destination !== "claude") {
    throw new Error("Invalid pending PaleSnake sync.");
  }
  return {
    pairs,
    pending: {
      pair: parsePair(pending.pair),
      destination: pending.destination,
      before: pending.before === null ? null : parseCheckpoint(pending.before),
    },
  };
}

async function saveState(path: string, state: SyncState) {
  const temporary = path + "." + randomUUID();
  try {
    await writeFile(temporary, JSON.stringify(state) + "\n", { flag: "wx", mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

function replacePair(state: SyncState, pair: Pair) {
  state.pairs = state.pairs.filter((prior) => prior.codex.id !== pair.codex.id && prior.claude.id !== pair.claude.id);
  state.pairs.push(pair);
  delete state.pending;
}

async function recoverState(path: string, state: SyncState) {
  const pending = state.pending;
  if (!pending) return;
  const target = pending.pair[pending.destination];
  const bytes = await optionalFile(target.path);
  if (bytes && includesCheckpoint(bytes, target)) {
    replacePair(state, pending.pair);
  } else if ((!bytes && !pending.before) ||
      (bytes && pending.before && bytes.length === pending.before.size && includesCheckpoint(bytes, pending.before))) {
    delete state.pending;
  } else {
    throw new Error("A previous sync was interrupted and its destination changed. PaleSnake kept both transcripts. Check the destination before syncing again.");
  }
  await saveState(path, state);
}

async function readConversation(entry: Conversation, cwd: string) {
  const bytes = await readFile(entry.path);
  const codex = entry.provider === "codex" ? await readCodexHistory(entry.path, bytes) : undefined;
  const records = codex?.records ?? parseJsonl(bytes.toString("utf8"));
  const session = codex?.session ?? parseClaudeSession(records);
  if (session.id !== entry.id || !await matchesDirectory(session.workingDirectory, cwd)) {
    throw new Error("The selected conversation changed. Run palesnake switch again.");
  }
  const turns = conversationTurns(session.events).turns;
  return { bytes, records, session, turns, checkpoint: checkpoint(session.id, entry.path, bytes, turns.length, codex?.lineage) };
}

async function appendTranscript(path: string, previous: Buffer, addition: Buffer) {
  const file = await open(path, constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW);
  try {
    const current = await file.readFile();
    const [opened, named] = await Promise.all([file.stat(), stat(path)]);
    if (!current.equals(previous) || opened.size !== previous.length || opened.ino !== named.ino || opened.dev !== named.dev) {
      throw new Error("The destination changed while syncing. Close that conversation and try again.");
    }
    const write = await file.write(addition);
    if (write.bytesWritten !== addition.length) throw new Error("Could not save the entire sync. Check the destination transcript.");
    await file.sync();
  } finally {
    await file.close();
  }
}

export async function syncConversation(
  selected: Conversation,
  conversations: Conversation[],
  cwd: string,
): Promise<SyncResult> {
  const root = process.env.PALESNAKE_STATE_DIR ??
    join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "palesnake");
  await mkdir(root, { recursive: true, mode: 0o700 });
  const statePath = join(root, digest(Buffer.from(cwd)) + ".json");
  const lock = statePath + ".lock";
  try {
    await mkdir(lock, { mode: 0o700 });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") {
      throw new Error(`Another sync is using this project. If no sync is running, remove the stale lock at ${lock}.`);
    }
    throw error;
  }

  try {
    const state = await readState(statePath);
    await recoverState(statePath, state);
    const source = await readConversation(selected, cwd);
    const provider = selected.provider === "codex" ? "claude" : "codex";
    const prior = state.pairs.find((pair) => pair[selected.provider].id === selected.id);
    const counterpart = prior && conversations.find((entry) => entry.provider === provider && entry.id === prior[provider].id);
    if (prior && !counterpart && await Bun.file(prior[provider].path).exists()) {
      throw new Error("The paired conversation is outside the current session history. Restore it before syncing.");
    }

    let prepared: PreparedSession;
    let addition: Buffer;
    let destination: Checkpoint;
    let previous: Awaited<ReturnType<typeof readConversation>> | undefined;
    if (prior && counterpart) {
      previous = await readConversation(counterpart, cwd);
      if (!includesCheckpoint(source.bytes, prior[selected.provider]) ||
          !includesCheckpoint(previous.bytes, prior[provider]) ||
          source.checkpoint.lineage !== prior[selected.provider].lineage ||
          previous.checkpoint.lineage !== prior[provider].lineage) {
        throw new Error("A paired transcript was rewritten. PaleSnake kept both histories.");
      }

      const newTurns = source.turns.length - prior[selected.provider].turns;
      const otherTurns = previous.turns.length - prior[provider].turns;
      if (newTurns < 0 || otherTurns < 0) throw new Error("A paired transcript lost recorded turns.");
      if (newTurns === 0) {
        if (otherTurns) throw new Error(`Select the ${provider} copy to bring its new turns back into ${selected.provider}.`);
        return {
          action: "unchanged",
          provider,
          session: { id: previous.session.id, path: counterpart.path, report: { native: 0, historical: 0, skipped: 0, skippedRecords: 0, notices: [] } },
        };
      }
      if (otherTurns) throw new Error("Both copies have new turns. PaleSnake kept both histories so neither branch is lost.");

      const start = source.turns[prior[selected.provider].turns]?.prompt.sequence;
      if (start === undefined) throw new Error("Could not locate the first new turn.");
      const delta = { ...source.session, workingDirectory: cwd, events: source.session.events.slice(start) };

      if (provider === "codex") {
        const nextOrdinal = previous.records.reduce(
          (next, row) => typeof row.ordinal === "number" ? Math.max(next, row.ordinal + 1) : next,
          previous.records.length,
        );
        prepared = prepareCodexSession(delta, { id: counterpart.id, path: counterpart.path, nextOrdinal });
      } else {
        const leaf = asString(previous.records.findLast(isClaudeMessage)?.uuid);
        if (!leaf) throw new Error("Could not locate the Claude conversation's last message.");
        prepared = await prepareClaudeSession(delta, {
          id: counterpart.id, path: counterpart.path, leaf, promptIndex: previous.turns.length,
          version: previous.session.providerVersion,
        });
      }

      const separator = previous.bytes[previous.bytes.length - 1] === 10 ? "" : "\n";
      addition = Buffer.from(separator + prepared.jsonl + "\n");
      destination = checkpoint(prepared.id, prepared.path, Buffer.concat([previous.bytes, addition]),
        previous.turns.length + newTurns, previous.checkpoint.lineage);
    } else {
      const session = { ...source.session, workingDirectory: cwd, title: selected.title };
      prepared = provider === "codex" ? prepareCodexSession(session) : await prepareClaudeSession(session);
      addition = Buffer.from(prepared.jsonl + "\n");
      destination = checkpoint(prepared.id, prepared.path, addition, source.turns.length);
    }

    const pair: Pair = provider === "codex"
      ? { codex: destination, claude: source.checkpoint }
      : { codex: source.checkpoint, claude: destination };
    state.pending = { pair, destination: provider, before: previous?.checkpoint ?? null };
    await saveState(statePath, state);
    if (previous) await appendTranscript(prepared.path, previous.bytes, addition);
    else await writeSessionFile(prepared.path, prepared.jsonl);
    if (!includesCheckpoint(await readFile(prepared.path), destination)) {
      throw new Error("The destination changed during sync. Close it before checking the transcript.");
    }
    replacePair(state, pair);
    await saveState(statePath, state);
    return { action: previous ? "updated" : "created", provider, session: prepared };
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}
