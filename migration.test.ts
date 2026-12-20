import { test, expect } from "bun:test";
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readdir, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, basename } from "node:path";
import { readCodexSession } from "./src/providers/codex";
import { readClaudeSession } from "./src/providers/claude";
import { asObject, isJsonValue, readJsonl, writeSessionFile } from "./src/types";
import type { JsonObject, Provider, Session, MessageRole } from "./src/types";

const entrypoint = join(import.meta.dir, "main.ts");
const live = process.env.PALESNAKE_LIVE === "1";
const readers = { codex: readCodexSession, claude: readClaudeSession };

type TextMessage = { role: MessageRole; text: string };
type Env = Record<string, string | undefined>;
type TestContext = { root: string; cwd: string; env: Env };

async function withWorkspace(
  action: (context: TestContext) => Promise<void>,
  useRealHomes = false,
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "palesnake-test-")));
  const cwd = join(root, "workspace");
  try {
    await mkdir(cwd);
    const env = { ...process.env };
    env.PALESNAKE_STATE_DIR = join(root, "sync-state");
    if (!useRealHomes) {
      env.CODEX_HOME = join(root, "codex");
      env.CLAUDE_CONFIG_DIR = join(root, "claude");
      await mkdir(env.CODEX_HOME);
      await mkdir(env.CLAUDE_CONFIG_DIR);
    }
    await action({ root, cwd, env });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function run(cmd: string[], ctx: TestContext, timeout = 30_000) {
  const result = Bun.spawnSync({
    cmd,
    cwd: ctx.cwd,
    env: ctx.env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout,
    killSignal: "SIGKILL",
  });
  return {
    ok: result.exitCode === 0,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

function requireSuccess(result: ReturnType<typeof run>) {
  if (!result.ok)
    throw new Error(`Command failed:\n${result.stderr}\n${result.stdout}`);
  return result.stdout;
}

function runPaleSnake(ctx: TestContext, ...args: string[]) {
  return run([process.execPath, entrypoint, ...args], ctx);
}

function generated(output: string) {
  const id = output.match(/^Session ID: ([\da-f-]+)\s*$/im)?.[1];
  const path = output.match(/^Path: (.+)$/m)?.[1]?.trim();
  if (!id || !path || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id)) {
    throw new Error(`Cannot find generated session in output:\n${output}`);
  }
  if (!basename(path).endsWith(`${id}.jsonl`))
    throw new Error("Unexpected session filename.");
  return { id, path };
}

function messagesOf(session: Session): TextMessage[] {
  return session.events.flatMap((event) =>
    event.type === "message" ? [{ role: event.role, text: event.text }] : [],
  );
}

function conversation(code: string): TextMessage[] {
  return [
    {
      role: "user",
      text: `Our fictional verification code is ${code}. Remember it.`,
    },
    { role: "assistant", text: "Understood." },
    { role: "user", text: "Our fictional team has 47 members." },
    { role: "assistant", text: "Noted." },
    { role: "user", text: "Our fictional project is named Silver Fox." },
    { role: "assistant", text: "I will remember that." },
  ];
}

// Independent, synthetic native fixtures; do not use the serializer under test.
async function fixture(
  ctx: TestContext,
  provider: Provider,
  messages: TextMessage[],
  toolRecords: JsonObject[] = [],
) {
  const id = randomUUID();
  const timestamp = new Date().toISOString();
  const records: JsonObject[] = [];
  if (provider === "codex") {
    records.push({
      timestamp,
      type: "session_meta",
      payload: {
        id,
        timestamp,
        cwd: ctx.cwd,
        cli_version: "0.177.3",
        source: "cli",
        thread_source: "user",
      },
    });
    records.push({
      timestamp,
      type: "response_item",
      payload: {
        type: "message",
        role: "developer",
        content: [
          {
            type: "input_text",
            text: "Synthetic harness instruction, not a conversation message.",
          },
        ],
      },
    });
    records.push(codexItem({
      type: "message",
      role: "user",
      internal_chat_message_metadata_passthrough: {
        content_item_kinds: ["agents_md.instructions", "environments.environment_context"],
      },
      content: [
        { type: "input_text", text: "Synthetic project instructions." },
        { type: "input_text", text: "<environment_context>synthetic cwd</environment_context>" },
      ],
    }));
    let turnId = randomUUID();
    let insertedTools = false;
    for (const message of messages) {
      if (message.role === "user") {
        turnId = randomUUID();
        records.push({
          timestamp,
          type: "event_msg",
          payload: { type: "task_started", turn_id: turnId },
        });
      }
      if (message.role === "assistant" && !insertedTools) {
        for (const record of toolRecords) {
          const payload = asObject(record.payload);
          records.push({
            timestamp, ...record,
            ...(payload?.type === "item_completed" ? { payload: { ...payload, turn_id: turnId } } : {}),
          });
        }
        insertedTools = true;
      }
      records.push({
        timestamp,
        type: "response_item",
        payload: {
          type: "message",
          role: message.role,
          content: [
            {
              type: message.role === "user" ? "input_text" : "output_text",
              text: message.text,
            },
          ],
        },
      });
      // Replay event duplicates must not become extra messages.
      records.push({
        timestamp,
        type: "event_msg",
        payload: {
          type: message.role === "user" ? "user_message" : "agent_message",
          message: message.text,
        },
      });
      if (message.role === "assistant")
        records.push({
          timestamp,
          type: "event_msg",
          payload: { type: "task_complete", turn_id: turnId },
        });
    }
  } else {
    let parentUuid: string | null = null;
    let insertedTools = false;
    function append(record: JsonObject) {
      const uuid = randomUUID();
      records.push({
        timestamp, uuid, parentUuid, sessionId: id, cwd: ctx.cwd,
        version: "2.1.346", isSidechain: false, ...record,
      });
      parentUuid = uuid;
    }
    for (const message of messages) {
      if (message.role === "assistant" && !insertedTools) {
        for (const record of toolRecords) append(record);
        insertedTools = true;
      }
      append({
        type: message.role,
        ...(message.role === "user" ? { rowSource: "local", promptSource: "sdk", turnOrigin: "sdk" } : {}),
        message: {
          role: message.role,
          content:
            message.role === "user"
              ? message.text
              : [{ type: "text", text: message.text }],
        },
      });
    }
  }
  const path = join(ctx.root, `${id}.jsonl`);
  const original =
    records.map((record) => JSON.stringify(record)).join("\n") + "\n";
  await Bun.write(path, original);
  return { id, path, original };
}

const toolConversation: TextMessage[] = [
  { role: "user", text: "Collect the sample output." },
  { role: "assistant", text: "The operation was recorded." },
];

function codexItem(payload: JsonObject): JsonObject {
  return { type: "response_item", payload };
}

function directCall(args: JsonObject, id = "call_source"): JsonObject {
  return codexItem({ type: "function_call", name: "exec_command", call_id: id, arguments: JSON.stringify(args) });
}

function directResult(output: string, code: number, id = "call_source"): JsonObject {
  return codexItem({
    type: "function_call_output", call_id: id,
    output: `Chunk ID: a1b2\nWall time: 0.0002 seconds\nProcess exited with code ${code}\nOutput:\n${output}`,
  });
}

function codeMode(ctx: TestContext, script: string, output: string): JsonObject[] {
  return [
    codexItem({ type: "custom_tool_call", call_id: "call_cell", name: "exec", input: script, status: "completed" }),
    {
      type: "event_msg",
      payload: {
        type: "item_completed",
        item: {
          type: "CommandExecution", id: "exec_underlying", process_id: "11080",
          command: ["/bin/zsh", "-lc", "pwd"], cwd: `file://${ctx.cwd}`,
          source: "unified_exec_startup", status: "completed", exit_code: 0,
          duration: { secs: 0, nanos: 153708 }, aggregated_output: output,
        },
      },
    },
    codexItem({
      type: "custom_tool_call_output", call_id: "call_cell",
      output: [
        { type: "input_text", text: "Script completed\nWall time 0.0 seconds\nOutput:\n" },
        { type: "input_text", text: output },
      ],
    }),
  ];
}

function claudeCall(input: JsonObject, name = "Bash", id = "toolu_source"): JsonObject {
  return {
    type: "assistant",
    message: {
      id: "msg_tools", role: "assistant",
      content: [{ type: "tool_use", id, name, input, caller: { type: "direct" } }],
    },
  };
}

function claudeResult(output: string, isError: boolean, id = "toolu_source"): JsonObject {
  return {
    type: "user",
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: output, is_error: isError }] },
    toolUseResult: { stdout: isError ? "" : output, stderr: isError ? output : "", interrupted: false },
  };
}

async function migrateFixture(ctx: TestContext, source: Provider, records: JsonObject[]) {
  const destination = source === "codex" ? "claude" : "codex";
  const input = await fixture(ctx, source, toolConversation, records);
  const output = requireSuccess(runPaleSnake(ctx, "migrate", source, destination, input.path));
  const result = generated(output);
  expect(result.id).not.toBe(input.id);
  expect(await Bun.file(input.path).text()).toBe(input.original);
  return { result, output, input, session: await readers[destination](result.path) };
}

function pairedTool(session: Session) {
  const call = session.events.find((event) => event.type === "tool_call");
  const result = session.events.find((event) => event.type === "tool_result");
  if (!call || !result) throw new Error("Expected a tool call and result.");
  expect(result.callId).toBe(call.callId);
  return { call, result };
}

for (const provider of ["codex", "claude"] as const) {
  test(`${provider}: generate and parse a new session`, async () => {
    await withWorkspace(async (ctx) => {
      const result = generated(
        requireSuccess(runPaleSnake(ctx, "sample", provider)),
      );
      const session = await readers[provider](result.path);
      expect(session.id).toBe(result.id);
      expect(session.provider).toBe(provider);
      expect(messagesOf(session)).toEqual([
        {
          role: "user",
          text: `My secret test word is ${provider === "codex" ? "Emerald" : "Sapphire"}.`,
        },
        {
          role: "assistant",
          text: `Understood. I will remember ${provider === "codex" ? "Emerald" : "Sapphire"}.`,
        },
      ]);
    });
  }, 60_000);
}

const directions = [
  ["codex", "claude"],
  ["claude", "codex"],
] as const;

test("Codex switch migrates a compressed ancestor prefix and reports image omissions", async () => {
  await withWorkspace(async (ctx) => {
    const parent = await fixture(ctx, "codex", [
      { role: "user", text: "Inherited café" },
      { role: "assistant", text: "Inherited reply" },
      { role: "user", text: "Parent-only prompt" },
      { role: "assistant", text: "Parent-only reply" },
    ]);
    const child = await fixture(ctx, "codex", [
      { role: "user", text: "Child prompt" },
      { role: "assistant", text: "Child reply" },
    ]);
    const archive = join(ctx.root, "codex", "archived_sessions");
    const sessions = join(ctx.root, "codex", "sessions");
    await mkdir(archive);
    await mkdir(sessions);
    const parentRows = await readJsonl(parent.path);
    const cutoff = parentRows.findLastIndex((row) => asObject(row.payload)?.type === "task_started");
    const encode = (rows: JsonObject[], start = 0) =>
      rows.map((row, index) => JSON.stringify({ ...row, ordinal: start + index }) + "\n").join("");
    await Bun.write(join(archive, `rollout-archive-${parent.id}.jsonl.zst`),
      await Bun.zstdCompress(Buffer.from(encode(parentRows))));
    const childRows = await readJsonl(child.path);
    const metadata = asObject(childRows[0]?.payload);
    if (!metadata || !childRows[0]) throw new Error("Missing child fixture metadata.");
    metadata.history_base = {
      thread_id: parent.id, end_ordinal_exclusive: cutoff,
      end_byte_offset: Buffer.byteLength(encode(parentRows.slice(0, cutoff))),
    };
    const prompt = childRows.find((row) =>
      Array.isArray(asObject(row.payload)?.content) &&
      asObject((asObject(row.payload)?.content as JsonObject[])[0])?.text === "Child prompt");
    const payload = asObject(prompt?.payload);
    if (!Array.isArray(payload?.content)) throw new Error("Missing child fixture prompt.");
    payload.content.push({ type: "input_image", image_url: "omitted-image-payload" });
    childRows.push({ type: "compacted", payload: { replacement_history: [] } });
    const rollout = join(sessions, `rollout-child-${child.id}.jsonl`);
    const original = encode(childRows, cutoff);
    await Bun.write(rollout, original);

    const processResult = Bun.spawnSync({
      cmd: [process.execPath, entrypoint, "switch"], cwd: ctx.cwd, env: ctx.env,
      stdin: new Blob(["1\n"]), stdout: "pipe", stderr: "pipe",
    });
    const output = requireSuccess({
      ok: processResult.exitCode === 0, stdout: processResult.stdout.toString(), stderr: processResult.stderr.toString(),
    });
    expect(output).toContain("Skipped input_image");
    expect(output).toContain("Skipped compaction snapshot");
    const result = generated(output);
    expect(messagesOf(await readClaudeSession(result.path)).map((message) => message.text)).toEqual([
      "Inherited café", "Inherited reply", "Child prompt\n[Codex message attachment omitted]", "Child reply",
    ]);
    expect(await Bun.file(result.path).text()).not.toContain("omitted-image-payload");
    expect(await Bun.file(rollout).text()).toBe(original);
  });
});

test("workspace picker lists titles and syncs only new turns in either direction", async () => {
  await withWorkspace(async (ctx) => {
    const original = await fixture(ctx, "codex", [
      { role: "user", text: "Original prompt" },
      { role: "assistant", text: "Original reply" },
    ]);
    const rolloutDir = join(ctx.root, "codex", "sessions");
    await mkdir(rolloutDir);
    const rollout = join(rolloutDir, `rollout-${original.id}.jsonl`);
    await Bun.write(rollout, original.original);
    await Bun.write(join(ctx.root, "codex", "session_index.jsonl"),
      JSON.stringify({ id: original.id, thread_name: "My Codex title" }) + "\n");
    await Bun.write(join(rolloutDir, "rollout-other.jsonl"), original.original.replace(ctx.cwd, ctx.root));

    function choose(provider: "Codex" | "Claude") {
      const listing = requireSuccess(runPaleSnake(ctx, "list"));
      const choice = listing.match(new RegExp(`^(\\d+)\\. \\[${provider}\\]`, "m"))?.[1];
      if (!choice) throw new Error("Conversation not listed.");
      return pick(choice + "\n");
    }

    function pick(input: string) {
      const processResult = Bun.spawnSync({
        cmd: [process.execPath, entrypoint, "switch"], cwd: ctx.cwd, env: ctx.env,
        stdin: new Blob([input]), stdout: "pipe", stderr: "pipe",
      });
      return { ok: processResult.exitCode === 0, stdout: processResult.stdout.toString(), stderr: processResult.stderr.toString() };
    }

    async function appendCodexTurn(prompt: string) {
      const next = await fixture(ctx, "codex", [
        { role: "user", text: prompt }, { role: "assistant", text: "Codex replied" },
      ]);
      await appendFile(rollout, next.original.split("\n").slice(1).join("\n"));
    }

    async function appendClaudeTurn(path: string, id: string, prompt: string) {
      const rows = await readJsonl(path);
      const leaf = rows.findLast((row) => row.type === "assistant")?.uuid;
      const uuid = randomUUID();
      const common = { cwd: ctx.cwd, sessionId: id, version: "2.1.346" };
      await appendFile(path, [
        { ...common, type: "user", uuid, parentUuid: leaf, message: { role: "user", content: prompt } },
        { ...common, type: "assistant", uuid: randomUUID(), parentUuid: uuid, message: { role: "assistant", content: "Claude replied" } },
      ].map((row) => JSON.stringify(row) + "\n").join(""));
    }

    expect(requireSuccess(runPaleSnake(ctx, "list")).trim()).toBe("1. [Codex] My Codex title");
    expect(requireSuccess(pick("99\n\n"))).toContain("Enter a number from the list");
    expect(await readdir(join(ctx.root, "claude"))).toEqual([]);
    const first = generated(requireSuccess(choose("Codex")));
    const firstBytes = await Bun.file(first.path).text();
    expect(await Bun.file(rollout).text()).toBe(original.original);
    expect(requireSuccess(choose("Codex"))).toContain("up to date");
    expect(await Bun.file(first.path).text()).toBe(firstBytes);
    expect(requireSuccess(runPaleSnake(ctx, "list"))).toContain("[Claude] My Codex title");

    await appendFile(first.path, JSON.stringify({ type: "custom-title", customTitle: "My Claude title", sessionId: first.id }) + "\n");
    expect(requireSuccess(runPaleSnake(ctx, "list"))).toContain("[Claude] My Claude title");
    await appendCodexTurn("Second Codex prompt");
    const filtered = requireSuccess(pick("no such title\n1\n/\nCODEX TIT\n1\n"));
    expect(filtered).toContain("No matching titles.");
    expect(filtered).toContain("Enter a number from the list");
    expect(filtered).toMatch(/search by title.*: 1\. \[Codex\] My Codex title\nEnter a number/);
    const updated = generated(filtered);
    expect(updated.id).toBe(first.id);
    expect(updated.path).toBe(first.path);
    expect((await Bun.file(first.path).text()).startsWith(firstBytes)).toBe(true);
    expect(messagesOf(await readClaudeSession(first.path)).map((message) => message.text)).toEqual([
      "Original prompt", "Original reply", "Second Codex prompt", "Codex replied",
    ]);

    const stateDir = join(ctx.root, "sync-state");
    const [stateFile] = await readdir(stateDir);
    if (!stateFile) throw new Error("Sync state file was not created.");
    const statePath = join(stateDir, stateFile);
    function firstPair(raw: string) {
      const value: unknown = JSON.parse(raw);
      const pairs = isJsonValue(value) ? asObject(value)?.pairs : undefined;
      const pair = Array.isArray(pairs) ? asObject(pairs[0]) : undefined;
      if (!pair) throw new Error("Missing sync pair in test state.");
      return pair;
    }
    const beforeSync = firstPair(await Bun.file(statePath).text());
    await appendClaudeTurn(first.path, first.id, "Third from Claude");
    const previousCodex = await Bun.file(rollout).text();
    const back = generated(requireSuccess(choose("Claude")));
    expect(back.id).toBe(original.id);
    expect((await Bun.file(rollout).text()).startsWith(previousCodex)).toBe(true);
    expect(messagesOf(await readCodexSession(rollout)).at(-2)?.text).toBe("Third from Claude");
    expect(requireSuccess(choose("Claude"))).toContain("up to date");

    const saved = await Bun.file(statePath).text();
    // Simulate a stop after writing the transcript and before committing the checkpoint.
    await Bun.write(statePath, JSON.stringify({
      pairs: [beforeSync],
      pending: { pair: firstPair(saved), destination: "codex", before: beforeSync.codex },
    }));
    const committedTranscript = await Bun.file(rollout).text();
    expect(requireSuccess(choose("Claude"))).toContain("up to date");
    const recovered: unknown = JSON.parse(await Bun.file(statePath).text());
    const committed: unknown = JSON.parse(saved);
    expect(recovered).toEqual(committed);
    expect(await Bun.file(rollout).text()).toBe(committedTranscript);

    await appendCodexTurn("Codex branch");
    await appendClaudeTurn(first.path, first.id, "Claude branch");
    const codexBranch = await Bun.file(rollout).text();
    const claudeBranch = await Bun.file(first.path).text();
    expect(choose("Codex").stderr).toContain("Both copies have new turns");
    expect(await Bun.file(rollout).text()).toBe(codexBranch);
    expect(await Bun.file(first.path).text()).toBe(claudeBranch);
  });
});

test("session writes are private and never replace an existing destination", async () => {
  await withWorkspace(async ({ cwd }) => {
    const path = join(cwd, "session.jsonl");
    await writeSessionFile(path, '{"text":"first transcript"}');
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    await expect(writeSessionFile(path, '{"text":"replacement"}')).rejects.toMatchObject({ code: "EEXIST" });
    expect(await Bun.file(path).text()).toBe('{"text":"first transcript"}\n');
    expect(await readdir(cwd)).toEqual(["session.jsonl"]);
  });
});

test("invalid CLI arguments do not create destination files", async () => {
  await withWorkspace(async (ctx) => {
    const input = await fixture(ctx, "codex", toolConversation);
    expect(runPaleSnake(ctx, "migrate", "codex", "claude", input.path, "--dry-run").ok).toBe(false);
    expect(runPaleSnake(ctx, "sample", "codex", "--unexpected").ok).toBe(false);
    expect(runPaleSnake(ctx, "switch", "codex").ok).toBe(false);
    expect(await Bun.file(input.path).text()).toBe(input.original);
    expect(await readdir(join(ctx.root, "codex"))).toEqual([]);
    expect(await readdir(join(ctx.root, "claude"))).toEqual([]);
  });
});

for (const [source, destination] of directions) {
  test(`${source} -> ${destination}: preserve messages, order, fresh ID and original bytes`, async () => {
    await withWorkspace(async (ctx) => {
      const expected = conversation(randomUUID());
      const input = await fixture(ctx, source, expected);
      const result = generated(
        requireSuccess(
          runPaleSnake(ctx, "migrate", source, destination, input.path),
        ),
      );
      const session = await readers[destination](result.path);
      expect(session.id).toBe(result.id);
      expect(session.id).not.toBe(input.id);
      expect(session.provider).toBe(destination);
      expect(session.workingDirectory).toBe(ctx.cwd);
      expect(messagesOf(session)).toEqual(expected);
      expect(session.events.map((event) => event.sequence)).toEqual([
        0, 1, 2, 3, 4, 5,
      ]);
      expect(await Bun.file(input.path).text()).toBe(input.original);
    });
  }, 60_000);

  test(`${source} -> ${destination}: reject an incomplete conversation`, async () => {
    await withWorkspace(async (ctx) => {
      const input = await fixture(ctx, source, [
        { role: "user", text: "Unanswered prompt." },
      ]);
      const result = runPaleSnake(
        ctx,
        "migrate",
        source,
        destination,
        input.path,
      );
      expect(result.ok).toBe(false);
      expect(result.stderr).toMatch(/incomplete/i);
      expect(await Bun.file(input.path).text()).toBe(input.original);
    });
  }, 60_000);

  test(`${source} -> ${destination}: reject calls with missing results`, async () => {
    await withWorkspace(async (ctx) => {
      const records = source === "codex" ? [directCall({ cmd: "pwd" })] : [claudeCall({ command: "pwd" })];
      const input = await fixture(ctx, source, toolConversation, records);
      const result = runPaleSnake(
        ctx,
        "migrate",
        source,
        destination,
        input.path,
      );
      expect(result.ok).toBe(false);
      expect(result.stderr).toMatch(/missing tool result/i);
      expect(await Bun.file(input.path).text()).toBe(input.original);
    });
  }, 60_000);

  test(`${source} -> ${destination}: reject result IDs that do not link to a call`, async () => {
    await withWorkspace(async (ctx) => {
      const records = source === "codex"
        ? [directCall({ cmd: "pwd" }), directResult("recorded", 0, "call_other")]
        : [claudeCall({ command: "pwd" }), claudeResult("recorded", false, "toolu_other")];
      const input = await fixture(ctx, source, toolConversation, records);
      const result = runPaleSnake(ctx, "migrate", source, destination, input.path);
      expect(result.ok).toBe(false);
      expect(result.stderr).toMatch(/no pending call/i);
    });
  });

  test(`${source} -> ${destination}: rejects duplicate calls, compaction, and invalid JSON`, async () => {
    await withWorkspace(async (ctx) => {
      const call = source === "codex" ? directCall({ cmd: "pwd" }) : claudeCall({ command: "pwd" });
      const compacted: JsonObject = source === "codex"
        ? { type: "compacted" }
        : { type: "system", subtype: "compact_boundary" };
      for (const [records, error] of [
        [[call, call], /duplicate tool call/i],
        [[compacted], /compacted sessions/i],
      ] as const) {
        const input = await fixture(ctx, source, toolConversation, [...records]);
        const failure = runPaleSnake(ctx, "migrate", source, destination, input.path);
        expect(failure.ok).toBe(false);
        expect(failure.stderr).toMatch(error);
        expect(await Bun.file(input.path).text()).toBe(input.original);
      }

      const malformed = await fixture(ctx, source, toolConversation);
      const content = malformed.original + "{invalid json";
      await Bun.write(malformed.path, content);
      const failure = runPaleSnake(ctx, "migrate", source, destination, malformed.path);
      expect(failure.ok).toBe(false);
      expect(failure.stderr).toMatch(/Invalid JSON at line \d+/);
      expect(await Bun.file(malformed.path).text()).toBe(content);
      expect(await readdir(join(ctx.root, destination))).toEqual([]);
    });
  });

  test.skipIf(!live)(
    `${source} -> ${destination}: native model recalls migrated history`,
    async () => {
      await withWorkspace(async (ctx) => {
        const code = `PS-${randomUUID()}`;
        const input = await fixture(ctx, source, conversation(code));
        const result = generated(
          requireSuccess(
            runPaleSnake(ctx, "migrate", source, destination, input.path),
          ),
        );
        try {
          const prompt =
            "What is the fictional verification code from our conversation? Reply with exactly that code and nothing else. Do not use tools.";
          const cmd =
            destination === "codex"
              ? [
                  "codex",
                  "exec",
                  "--skip-git-repo-check",
                  "--sandbox",
                  "read-only",
                  "resume",
                  result.id,
                  prompt,
                ]
              : [
                  "claude",
                  "--resume",
                  result.id,
                  "--tools",
                  "",
                  "--output-format",
                  "text",
                  "-p",
                  prompt,
                ];
          const answer = requireSuccess(run(cmd, ctx, 180_000)).trim();
          expect(answer).toBe(code);
          expect(await Bun.file(input.path).text()).toBe(input.original);
        } finally {
          // Only remove the new transcript produced by this test, not provider databases.
          await rm(result.path, { force: true });
        }
      }, true);
    },
    240_000,
  );

  test.skipIf(!live)(
    `${source} -> ${destination}: native model recalls a marker found only in a tool result`,
    async () => {
      await withWorkspace(async (ctx) => {
        const marker = `PS-TOOL-${randomUUID()}`;
        const records = source === "codex"
          ? [directCall({ cmd: "pwd" }), directResult(marker, 0)]
          : [claudeCall({ command: "pwd" }), claudeResult(marker, false)];
        const { result, output } = await migrateFixture(ctx, source, records);
        try {
          expect(output).toContain("1 native, 0 historical, 0 skipped");
          const prompt = "What exact marker starting with PS-TOOL appeared in the previous shell tool result? Reply with only the marker. Do not use any tools.";
          if (destination === "codex") {
            const resultJsonl = requireSuccess(run([
              "codex", "-a", "never", "exec", "--skip-git-repo-check", "--sandbox", "read-only",
              "resume", "--json", "--ignore-user-config", "--disable", "shell_tool",
              "--disable", "unified_exec", result.id, prompt,
            ], ctx, 120_000));
            const items = resultJsonl.trim().split("\n").flatMap((line) => {
              const parsed: unknown = JSON.parse(line);
              const event = isJsonValue(parsed) ? asObject(parsed) : undefined;
              const item = asObject(event?.item);
              return event?.type === "item.completed" && item ? [item] : [];
            });
            expect(items.filter((item) => item.type !== "agent_message" && item.type !== "reasoning")).toEqual([]);
            const answer = items.findLast((item) => item.type === "agent_message")?.text;
            expect(typeof answer === "string" && answer.trim()).toBe(marker);
          } else {
            const answer = requireSuccess(run([
              "claude", "--safe-mode", "--no-session-persistence", "--resume", result.id,
              "--tools", "", "--output-format", "text", "-p", prompt,
            ], ctx, 120_000)).trim();
            expect(answer).toBe(marker);
          }
        } finally {
          await rm(result.path, { force: true });
        }
      }, true);
    },
    180_000,
  );
}

test("Codex direct exec -> Claude Bash preserves failures and parallel pairing without running commands", async () => {
  await withWorkspace(async (ctx) => {
    const sentinel = join(ctx.cwd, "command-ran");
    const command = `touch '${sentinel}'`;
    const { session, result, output } = await migrateFixture(ctx, "codex", [
      directCall({ cmd: command }), directCall({ cmd: "pwd" }, "call_parallel"),
      directResult("second result", 0, "call_parallel"), directResult("recorded stderr", 9),
    ]);
    expect(output).toContain("2 native, 0 historical, 0 skipped");
    expect(session.events.map((event) => event.type)).toEqual([
      "message", "tool_call", "tool_call", "tool_result", "tool_result", "message",
    ]);
    const calls = session.events.filter((event) => event.type === "tool_call");
    const results = session.events.filter((event) => event.type === "tool_result");
    expect(calls.map((call) => call.name)).toEqual(["Bash", "Bash"]);
    expect(calls[0]?.input).toEqual({ format: "json", value: { command } });
    expect(calls[0]?.callId).not.toBe("call_source");
    expect(results.map((entry) => entry.callId)).toEqual([calls[1]?.callId ?? "", calls[0]?.callId ?? ""]);
    expect(results.map((entry) => entry.isError)).toEqual([false, true]);
    expect(JSON.stringify(results[1]?.output)).toContain("recorded stderr");
    const rows = await readJsonl(result.path);
    const assistant = rows.find((row) => asObject(row.message)?.stop_reason === "tool_use");
    const outputRow = rows.find((row) => row.sourceToolAssistantUUID !== undefined);
    expect(outputRow?.parentUuid).toBe(assistant?.uuid);
    expect(outputRow?.origin).toBeUndefined();
    expect(await Bun.file(sentinel).exists()).toBe(false);
  });
});

test("Codex Code Mode -> Claude uses the recorded executor exit status for the captured pwd shape", async () => {
  await withWorkspace(async (ctx) => {
    const script = 'text((await tools.exec_command({cmd:"pwd"})).output)\n';
    const { session, output, input } = await migrateFixture(ctx, "codex", codeMode(ctx, script, `${ctx.cwd}\n`));
    const original = pairedTool(await readCodexSession(input.path));
    expect(original.result.exitCode).toBe(0);
    expect(original.result.durationMs).toBeCloseTo(0.153708);
    const tool = pairedTool(session);
    expect(output).toContain("1 native, 0 historical, 0 skipped");
    expect(tool.call.input).toEqual({ format: "json", value: { command: "pwd" } });
    expect(tool.result.isError).toBe(false);
    expect(tool.result.output?.value).toEqual([
      { type: "text", text: "Script completed\nWall time 0.0 seconds\nOutput:\n" },
      { type: "text", text: `${ctx.cwd}\n` },
      { type: "text", text: expect.stringContaining(JSON.stringify(script)) },
    ]);
  });
});

test("Codex Code Mode preserves ambiguous output and complex scripts as ordered assistant history", async () => {
  await withWorkspace(async (ctx) => {
    const sentinel = join(ctx.cwd, "cell-ran");
    const script = `await tools.exec_command({cmd:${JSON.stringify(`touch '${sentinel}'`)}}); text("unrelated");`;
    const complex = await migrateFixture(ctx, "codex", codeMode(ctx, script, "recorded output"));
    expect(complex.output).toContain("0 native, 1 historical, 0 skipped");
    const messages = messagesOf(complex.session);
    expect(messages.map((message) => message.role)).toEqual(["user", "assistant", "assistant", "assistant"]);
    expect(messages[1]?.text).toContain(JSON.stringify(script));
    expect(messages[2]?.text).toContain("recorded output");
    expect(messages[3]?.text).toBe(toolConversation[1]?.text);
    expect(await Bun.file(sentinel).exists()).toBe(false);

    const simple = codeMode(ctx, 'text((await tools.exec_command({cmd:"pwd"})).output)', "output without executor evidence");
    simple.splice(1, 1);
    const ambiguous = await migrateFixture(ctx, "codex", simple);
    expect(ambiguous.output).toContain("shell completion status is unavailable");
    expect(messagesOf(ambiguous.session)[2]?.text).not.toContain('"isError"');
  });
});

test("A mixed parallel batch retains call and result order as historical text", async () => {
  await withWorkspace(async (ctx) => {
    const { session, output } = await migrateFixture(ctx, "codex", [
      directCall({ cmd: "pwd" }),
      directCall({ cmd: "pwd", tty: true }, "call_interactive"),
      directResult("interactive output", 0, "call_interactive"),
      directResult("ordinary output", 0),
    ]);
    expect(output).toContain("0 native, 2 historical, 0 skipped");
    const messages = messagesOf(session);
    expect(messages).toHaveLength(6);
    expect(messages[1]?.text).toContain('"callId":"call_source"');
    expect(messages[2]?.text).toContain('"callId":"call_interactive"');
    expect(messages[3]?.text).toContain("interactive output");
    expect(messages[4]?.text).toContain("ordinary output");
  });
});

test("Claude Bash -> Codex preserves recorded error and both streams without inventing an exit code", async () => {
  await withWorkspace(async (ctx) => {
    const sentinel = join(ctx.cwd, "command-ran");
    const command = `touch '${sentinel}'`;
    const { session, input, output } = await migrateFixture(ctx, "claude", [
      claudeCall({ command, description: "Run a sample operation" }),
      claudeResult("recorded error", true),
    ]);
    expect(output).toContain("1 native, 0 historical, 0 skipped");
    const original = pairedTool(await readClaudeSession(input.path));
    expect(original.result.stdout).toBe("");
    expect(original.result.stderr).toBe("recorded error");
    expect(original.result.exitCode).toBeUndefined();
    const tool = pairedTool(session);
    expect(tool.call.callId).not.toBe("toolu_source");
    expect(tool.call.nativeType).toBe("function_call");
    expect(tool.call.input).toEqual({ format: "json", value: { cmd: command } });
    const serialized = JSON.stringify(tool.result.output?.value);
    expect(tool.result.output?.value).toEqual([
      { type: "text", text: "recorded error" },
      { type: "text", text: expect.stringContaining('"isError":true') },
    ]);
    expect(serialized).toContain("Run a sample operation");
    expect(serialized).not.toContain("exitCode");
    expect(await Bun.file(sentinel).exists()).toBe(false);
  });
});

test("Unsupported tools retain options and text, with media and permission omissions reported", async () => {
  await withWorkspace(async (ctx) => {
    const codex = await migrateFixture(ctx, "codex", [
      directCall({ cmd: "pwd", workdir: "/other", yield_time_ms: 5 }),
      directResult("some output", 0),
      directCall({ cmd: "pwd", tty: true }, "call_tty"),
      directResult("interactive output", 0, "call_tty"),
      codexItem({ type: "function_call", name: "request_permissions", call_id: "call_permissions", arguments: '{"permissions":{"read":["/private"]}}' }),
      codexItem({ type: "function_call_output", call_id: "call_permissions", output: "permission information" }),
    ]);
    expect(codex.output).toContain("0 native, 2 historical, 1 skipped");
    expect(codex.output.match(/^.*Historical exec_command.*$/gm)).toEqual([
      "- 2× Historical exec_command: no verified equivalent for this invocation or its options.",
    ]);
    const messages = JSON.stringify(messagesOf(codex.session));
    expect(messages).toContain("/other");
    expect(messages).toContain("yield_time_ms");
    expect(messages).not.toContain("permission information");

    const claude = await migrateFixture(ctx, "claude", [
      claudeCall({ path: "/example", apiKey: "omit-credential-field" }, "mcp__example__fetch"),
      {
        type: "user",
        message: {
          role: "user",
          content: [{
            type: "tool_result", tool_use_id: "toolu_source", is_error: false,
            content: [
              { type: "text", text: "readable part" },
              { type: "image", source: { type: "base64", data: "omit-image-data" } },
            ],
          }],
        },
      },
    ]);
    expect(claude.output).toContain("0 native, 1 historical, 0 skipped");
    expect(claude.output).toContain("Omitted 1 non-text or unsupported output block");
    expect(claude.output).toContain("Omitted private fields");
    const history = JSON.stringify(messagesOf(claude.session));
    expect(history).toContain("mcp__example__fetch");
    expect(history).toContain("readable part");
    expect(history).not.toContain("omit-image-data");
    expect(history).not.toContain("omit-credential-field");
  });
});
