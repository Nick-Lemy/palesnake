import { argv } from "bun";
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { basename, dirname } from "node:path";

import { readCodexSession, generateCodexSession } from "./src/providers/codex";

import {
  readClaudeSession,
  generateClaudeSession,
} from "./src/providers/claude";

import type { Provider, Session, GeneratedSession } from "./src/types";

const providers = {
  codex: {
    read: readCodexSession,
    generate: generateCodexSession,
  },
  claude: {
    read: readClaudeSession,
    generate: generateClaudeSession,
  },
};

const usage = `Usage:
  palesnake migrate <source> <destination> <session-path>
  palesnake update
  palesnake sync <codex|claude>

From a source checkout, use bun main.ts for migrate and sync.`;

function isProvider(value: string | undefined): value is Provider {
  return value === "codex" || value === "claude";
}

async function update(): Promise<number> {
  if (!Bun.isStandaloneExecutable) {
    throw new Error("Run palesnake update from an installed binary. Use Git to update a source checkout.");
  }

  const executable = await realpath(process.execPath);
  if (basename(executable) !== "palesnake") {
    throw new Error("The installed executable must be named palesnake. Run install.sh to install it.");
  }

  const installer = Bun.file(new URL("./install.sh", import.meta.url));
  if (!(await installer.exists())) {
    throw new Error("This build is missing its installer. Run install.sh to reinstall PaleSnake.");
  }

  const result = Bun.spawn(["/bin/sh"], {
    stdin: new Blob([await installer.arrayBuffer()]),
    stdout: "inherit",
    stderr: "inherit",
    env: { ...process.env, PALESNAKE_INSTALL_DIR: dirname(executable) },
  });
  return result.exited;
}

function printResult(provider: Provider, result: GeneratedSession) {
  console.log("\nSession generated successfully!");
  console.log(`Session ID: ${result.id}`);
  console.log(`Path: ${result.path}`);
  const { native, historical, skipped, skippedRecords, notices } = result.report;
  console.log(`Tool migration: ${native} native, ${historical} historical, ${skipped} skipped.`);
  if (skippedRecords) console.log(`Other records skipped: ${skippedRecords}`);
  const noticeCounts = new Map<string, number>();
  for (const notice of notices) {
    const line = notice.replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
    noticeCounts.set(line, (noticeCounts.get(line) ?? 0) + 1);
  }
  for (const [notice, count] of noticeCounts) {
    console.log(count === 1 ? `- ${notice}` : `- ${count}× ${notice}`);
  }

  const resume =
    provider === "codex"
      ? `codex resume ${result.id}`
      : `claude --resume ${result.id}`;

  console.log(`\nResume: ${resume}`);
}

async function main() {
  const args = argv.slice(2);
  const [command, source, destination, path] = args;

  if (command === "--help" || command === "-h") {
    console.log(usage);
    return;
  }

  if (command === "update" && args.length === 1) {
    process.exitCode = await update();
    return;
  }

  // Synthetic session generation

  if (command === "sync" && args.length === 2 && isProvider(source)) {
    const word = source === "codex" ? "Emerald" : "Sapphire";

    const timestamp = new Date().toISOString();
    const turnId = randomUUID();

    const session: Session = {
      id: randomUUID(),
      provider: source,
      workingDirectory: process.cwd(),
      createdAt: timestamp,

      events: [
        {
          id: randomUUID(),
          sequence: 0,
          timestamp,
          turnId,
          type: "message",
          role: "user",
          text: `My secret test word is ${word}.`,
        },
        {
          id: randomUUID(),
          sequence: 1,
          timestamp,
          turnId,
          type: "message",
          role: "assistant",
          text: `Understood. I will remember ${word}.`,
        },
      ],
    };

    const result = await providers[source].generate(session);

    printResult(source, result);
    return;
  }

  // Session migration

  if (
    command === "migrate" &&
    args.length === 4 &&
    isProvider(source) &&
    isProvider(destination) &&
    source !== destination &&
    path
  ) {
    console.log(`PaleSnake: ${source} → ${destination}`);

    const session = await providers[source].read(path);

    console.log(`Source session: ${session.id}`);
    console.log(`Source version: ${session.providerVersion}`);
    console.log(`Working directory: ${session.workingDirectory}`);
    console.log(`Events found: ${session.events.length}`);

    const result = await providers[destination].generate(session);

    printResult(destination, result);
    return;
  }

  console.error(usage);

  process.exitCode = 1;
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));

  process.exitCode = 1;
}
