import { test, expect } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, basename } from "node:path";
import { readCodexSession } from "./src/providers/codex";
import { readClaudeSession } from "./src/providers/claude";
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
  withTool = false,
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
    let turnId = randomUUID();
    for (const message of messages) {
      if (message.role === "user") {
        turnId = randomUUID();
        records.push({
          timestamp,
          type: "event_msg",
          payload: { type: "task_started", turn_id: turnId },
        });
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
      if (withTool && message.role === "assistant")
        records.push({
          timestamp,
          type: "response_item",
          payload: {
            type: "function_call",
            name: "exec_command",
            call_id: "call_test",
            arguments: "{}",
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
    for (const message of messages) {
      const uuid = randomUUID();
      records.push({
        timestamp,
        uuid,
        parentUuid,
        sessionId: id,
        cwd: ctx.cwd,
        version: "2.1.339",
        isSidechain: false,
        type: message.role,
        message: {
          role: message.role,
          content:
            message.role === "user"
              ? message.text
              : [
                  { type: "text", text: message.text },
                  ...(withTool
                    ? [
                        {
                          type: "tool_use",
                          id: "toolu_test",
                          name: "Bash",
                          input: { command: "pwd" },
                        },
                      ]
                    : []),
                ],
        },
      });
      parentUuid = uuid;
    }
  }
  const path = join(ctx.root, `${id}.jsonl`);
  const original =
    records.map((record) => JSON.stringify(record)).join("\n") + "\n";
  await Bun.write(path, original);
  return { id, path, original };
}

for (const provider of ["codex", "claude"] as const) {
  test(`${provider}: generate and parse a new session`, async () => {
    await withWorkspace(async (ctx) => {
      const result = generated(
        requireSuccess(runPaleSnake(ctx, "sync", provider)),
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

  test(`${source} -> ${destination}: reject unsupported tool calls instead of dropping them`, async () => {
    await withWorkspace(async (ctx) => {
      const input = await fixture(ctx, source, conversation("TEST"), true);
      const result = runPaleSnake(
        ctx,
        "migrate",
        source,
        destination,
        input.path,
      );
      expect(result.ok).toBe(false);
      expect(result.stderr).toMatch(/unsupported/i);
      expect(await Bun.file(input.path).text()).toBe(input.original);
    });
  }, 60_000);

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
}
