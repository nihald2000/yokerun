#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const realSelf = fs.realpathSync(fileURLToPath(import.meta.url));
const __dirname = path.dirname(realSelf);
const entry = path.resolve(__dirname, "..", "src", "main.ts");
const isWin = process.platform === "win32";
const tsxBin = path.resolve(
  __dirname,
  "..",
  "..",
  "..",
  "node_modules",
  ".bin",
  isWin ? "tsx.cmd" : "tsx"
);

const result = spawnSync(tsxBin, [entry, ...process.argv.slice(2)], {
  stdio: "inherit",
  env: process.env,
  shell: isWin,
});

if (result.error) {
  const fallback = spawnSync(isWin ? "npx.cmd" : "npx", ["tsx", entry, ...process.argv.slice(2)], {
    stdio: "inherit",
    env: process.env,
    shell: isWin,
  });
  process.exit(fallback.status ?? 1);
}
process.exit(result.status ?? 0);
