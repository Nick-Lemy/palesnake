import { argv } from "bun";
import { randomUUID } from "node:crypto";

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
  palesnake sync <codex|claude>

From a source checkout, use bun main.ts in place of palesnake.`;

function isProvider(value: string | undefined): value is Provider {
  return value === "codex" || value === "claude";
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
  const [, , command, source, destination, path] = argv;

  if (command === "--help" || command === "-h") {
    console.log(usage);
    return;
  }

  // Synthetic session generation

  if (command === "sync" && isProvider(source)) {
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
