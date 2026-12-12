import { argv } from "bun";
import { generateCodexSession } from "./src/providers/codex";
import { generateClaudeSession } from "./src/providers/claude";

const [, , command, agent] = argv;

if (command === "sync" && agent === "codex") {
  const session = await generateCodexSession(
    "My secret test word is Emerald.",
    "Understood. I will remember Emerald.",
  );

  console.log("Session generated successfully!");
  console.log(`Session ID: ${session.id}`);
  console.log(`Path: ${session.path}`);
  console.log(`Resume: codex resume ${session.id}`);
} else if (command === "sync" && agent === "claude") {
  const session = await generateClaudeSession(
    "My secret test word is Sapphire.",
    "Understood. I will remember Sapphire.",
  );

  console.log("Session generated successfully!");
  console.log(`Session ID: ${session.id}`);
  console.log(`Path: ${session.path}`);
  console.log(`Resume: claude --resume ${session.id}`);
} else {
  console.error("Usage: bun main.ts sync <codex|claude>");
  process.exitCode = 1;
}
