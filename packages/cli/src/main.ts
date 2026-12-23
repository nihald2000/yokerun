import { runYokerunCli } from "./index.ts";
import { createProcessIO } from "./render.ts";

async function main() {
  const io = createProcessIO();
  const argv = process.argv.slice(2);
  const cmd = argv[0] ?? "help";

  const result = await runYokerunCli(argv, { io });

  // `run`, `chat`, and `acp` stream directly via `io`; other commands print `result.stdout`.
  if (cmd !== "run" && cmd !== "chat" && cmd !== "acp" && result.stdout) {
    process.stdout.write(result.stdout.endsWith("\n") ? result.stdout : result.stdout + "\n");
  } else if (cmd === "run" && result.exitCode !== 0 && result.stdout && !argv.includes("--json")) {
    process.stderr.write(result.stdout + "\n");
  }

  process.exit(result.exitCode);
}

main().catch((err) => {
  process.stderr.write(`yokerun error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
