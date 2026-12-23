import fs from "node:fs";
import { parseArgs } from "node:util";
import { SandboxDaemon } from "./server.ts";
import { compileSandboxPolicy } from "../../core/src/sandbox/policy.ts";

const { values } = parseArgs({
  options: {
    host: { type: "string", default: "0.0.0.0" },
    port: { type: "string", default: "8080" },
  },
});

const sessionKey = (process.env.YOKERUN_SESSION_KEY ?? "").trim();
if (sessionKey.length < 32) throw new Error("YOKERUN_SESSION_KEY (>= 32 chars) is required");
const sessionId = process.env.YOKERUN_SESSION_ID ?? "sess_default";
const runId = process.env.YOKERUN_RUN_ID ?? "run_default";
const policy = process.env.YOKERUN_POLICY_B64
  ? JSON.parse(Buffer.from(process.env.YOKERUN_POLICY_B64, "base64").toString("utf8"))
  : compileSandboxPolicy({
      runId,
      phase: "agent",
      workspacePath: "/workspace",
      networkMode: "allowlist",
    });

for (const k of Object.keys(process.env)) {
  if (k.startsWith("MODAL_")) delete process.env[k];
}

fs.mkdirSync("/workspace", { recursive: true });
fs.mkdirSync("/memories", { recursive: true });
fs.mkdirSync("/tmp/yokerun", { recursive: true });
fs.mkdirSync("/oh/.shadow-git", { recursive: true });
if (process.platform === "linux" && process.getuid?.() === 0) {
  for (const directory of ["/workspace", "/workspace/.yokerun-home", "/tmp/yokerun"]) {
    fs.mkdirSync(directory, { recursive: true });
    fs.chownSync(directory, 1000, 1000);
    fs.chmodSync(directory, 0o700);
  }
}

const daemon = new SandboxDaemon({
  sessionId,
  runId,
  sessionKey,
  policy,
  workspacePath: "/workspace",
  memoriesPath: "/memories",
  tmpPath: "/tmp/yokerun",
  homePath: "/workspace/.yokerun-home",
  shadowGitDir: "/oh/.shadow-git",
  runAs: process.platform === "linux" && process.getuid?.() === 0 ? { uid: 1000, gid: 1000 } : undefined,
});

await daemon.listen(Number(values.port), values.host);
for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => void daemon.close().then(() => process.exit(0)));
}
