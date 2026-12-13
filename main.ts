import { argv } from "bun";

import { readCodexSession, generateCodexSession } from "./src/providers/codex";

import {
  readClaudeSession,
  generateClaudeSession,
} from "./src/providers/claude";

import type { Session } from "./src/types";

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

type Provider = keyof typeof providers;

function isProvider(value: unknown): value is Provider {
  return value === "codex" || value === "claude";
}

async function main() {
  const [, , command, source, destination, path] = argv;

  // Keep our original session-generation experiment.
  if (command === "sync" && isProvider(source)) {
    const word = source === "codex" ? "Emerald" : "Sapphire";

    const session: Session = {
      turns: [
        {
          user: `My secret test word is ${word}.`,
          assistant: `Understood. I will remember ${word}.`,
        },
      ],
    };

    const result = await providers[source].generate(session);

    printResult(source, result);
    return;
  }

  if (
    command !== "migrate" ||
    !isProvider(source) ||
    !isProvider(destination) ||
    source === destination ||
    !path
  ) {
    console.error(
      "Usage: bun main.ts migrate <codex|claude> <codex|claude> <session-path>",
    );

    process.exitCode = 1;
    return;
  }

  console.log(`PaleSnake: ${source} → ${destination}`);

  const session = await providers[source].read(path);

  console.log(`Found ${session.turns.length} conversation turns.`);

  const result = await providers[destination].generate(session);

  printResult(destination, result);
}

function printResult(provider: Provider, result: { id: string; path: string }) {
  console.log("\nSession generated successfully!");
  console.log(`Session ID: ${result.id}`);
  console.log(`Path: ${result.path}`);

  const resume =
    provider === "codex"
      ? `codex resume ${result.id}`
      : `claude --resume ${result.id}`;

  console.log(`\nResume: ${resume}`);
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);

  process.exitCode = 1;
}
