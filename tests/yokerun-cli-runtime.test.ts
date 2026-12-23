import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { YokerunRuntime } from "@yokerun/runtime";
import { runYokerunCli } from "@yokerun/cli";
import { runAcpStdioServer } from "../packages/cli/src/acp.ts";

function makeTempWorkspace(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "yokerun-cli-test-"));
}

function createCaptureIO(answers: string[] = []) {
  const out: string[] = [];
  const err: string[] = [];
  let idx = 0;
  return {
    out,
    err,
    io: {
      stdout: (c: string) => out.push(c),
      stderr: (c: string) => err.push(c),
      isTTY: true,
      promptLine: async () => answers[idx++] ?? "",
    },
  };
}

describe("Yokerun CLI-First Architecture", () => {
  it("runs an objective directly in-process with zero web server and persists session + run", async () => {
    const cwd = makeTempWorkspace();
    const runtime = new YokerunRuntime({ workspaceRoot: cwd, mock: true });
    try {
      const res = await runtime.runObjective({
        objective: "Summarize the local repository layout",
        model: "mock/demo",
        mode: "chat",
      });
      assert.equal(res.state.phase, "completed");
      assert.match(res.finalText, /\[yokerun:mock\]/);

      const sessions = await runtime.listSessions();
      assert.equal(sessions.length, 1);
      assert.equal(sessions[0]?.id, res.sessionId);

      const runs = await runtime.listRuns();
      assert.equal(runs.length, 1);
      assert.equal(runs[0]?.id, res.runId);
      assert.ok(fs.existsSync(path.join(cwd, ".yokerun")));
    } finally {
      await runtime.dispose();
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("enforces RiskPolicyGate interactive permission approval in CLI mode", async () => {
    const cwd = makeTempWorkspace();
    const runtime = new YokerunRuntime({
      workspaceRoot: cwd,
      mock: true,
      configOverrides: { confirmationPolicy: "always" },
    });
    const askedTools: string[] = [];
    try {
      const res = await runtime.runObjective({
        objective: "Please test permission gating now",
        model: "mock/demo",
        mode: "chat",
        onPermissionRequest: async (req) => {
          askedTools.push(req.permission);
          return "reject";
        },
      });
      assert.ok(askedTools.includes("bash"), "Expected RiskPolicyGate to prompt for bash approval");
      assert.equal(res.state.phase, "completed");
    } finally {
      await runtime.dispose();
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("executes `yoke config init`, `yoke doctor`, `yoke model probe`, and `yoke run --mock --json`", async () => {
    const cwd = makeTempWorkspace();
    try {
      const initRes = await runYokerunCli(["config", "init", "--cwd", cwd, "--json"]);
      assert.equal(initRes.exitCode, 0);
      assert.ok(fs.existsSync(path.join(cwd, ".yokerun", "config.json")));

      const docRes = await runYokerunCli(["doctor", "--cwd", cwd, "--json"]);
      assert.equal(docRes.exitCode, 0);
      const docData = docRes.data as { configPresent: boolean };
      assert.equal(docData.configPresent, true);

      const probeRes = await runYokerunCli(["model", "probe", "openai/gpt-4.1", "--json"]);
      assert.equal(probeRes.exitCode, 0);

      const cap = createCaptureIO();
      const runRes = await runYokerunCli(
        ["run", "Check CLI streaming", "--mock", "--mode", "chat", "--cwd", cwd, "--json"],
        { io: cap.io }
      );
      assert.equal(runRes.exitCode, 0);
      const ndjsonLines = cap.out.join("").trim().split("\n").filter(Boolean);
      assert.ok(ndjsonLines.length >= 1, "Expected NDJSON event lines on stdout");
      assert.doesNotThrow(() => JSON.parse(ndjsonLines[0]!));

      const runsRes = await runYokerunCli(["runs", "ls", "--cwd", cwd, "--json"]);
      assert.equal(runsRes.exitCode, 0);
      const runsData = runsRes.data as { runs: unknown[] };
      assert.equal(runsData.runs.length, 1);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("serves native stdio JSON-RPC 2.0 ACP handshake and session/prompt without HTTP", async () => {
    const cwd = makeTempWorkspace();
    const runtime = new YokerunRuntime({ workspaceRoot: cwd, mock: true });
    const input = new PassThrough();
    const output = new PassThrough();
    const lines: string[] = [];
    output.on("data", (chunk) => {
      for (const line of String(chunk).split("\n").filter(Boolean)) {
        lines.push(line);
      }
    });

    const serverPromise = runAcpStdioServer(runtime, { input, output, mock: true });
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }) + "\n");
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/new", params: { title: "Zed" } }) + "\n");
    input.write(
      JSON.stringify({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { text: "Hello ACP" } }) + "\n"
    );
    input.end();

    try {
      await serverPromise;
      const parsed = lines.map((l) => JSON.parse(l));
      const initMsg = parsed.find((m) => m.id === 1);
      const newSess = parsed.find((m) => m.id === 2);
      const promptMsg = parsed.find((m) => m.id === 3);

      assert.equal(initMsg?.result?.agentInfo?.name, "yokerun");
      assert.ok(newSess?.result?.sessionId);
      assert.equal(promptMsg?.result?.phase, "completed");
      assert.match(promptMsg?.result?.finalText ?? "", /\[yokerun:mock\]/);
    } finally {
      await runtime.dispose();
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});
