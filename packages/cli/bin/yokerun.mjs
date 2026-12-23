#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const entry = path.resolve(__dirname, "..", "src", "main.ts");
const tsxBin = path.resolve(__dirname, "..", "..", "..", "node_modules", ".bin", "tsx");

const result = spawnSync(tsxBin, [entry, ...process.argv.slice(2)], {
  stdio: "inherit",
  env: process.env,
});

if (result.error) {
  const fallback = spawnSync("npx", ["tsx", entry, ...process.argv.slice(2)], {
    stdio: "inherit",
    env: process.env,
  });
  process.exit(fallback.status ?? 1);
}
process.exit(result.status ?? 0);
