import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { YokerunRuntime } from "@yokerun/runtime";
import { runYokerunCli } from "@yokerun/cli";
import { runAcpStdioServer } from "../packages/cli/src/acp.ts";

function makeTempWorkspace(initGit = false): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yokerun-cli-test-"));
  if (initGit) {
    execSync('git init -q && git config user.email "t@yokerun.dev" && git config user.name "Test"', { cwd: dir });
    fs.writeFileSync(path.join(dir, "README.txt"), "hello\n", "utf8");
    execSync('git add -A && git commit -q -m "init"', { cwd: dir });
  }
  return dir;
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
      createReplReader: () => ({
        question: async () => (idx < answers.length ? answers[idx++]! : null),
        close: () => {},
      }),
    },
  };
}

describe("Yokerun CLI-First Architecture & Regression Suite", () => {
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

  it("enforces RiskPolicyGate interactive permission approval and renders policy/tool events", async () => {
    const cwd = makeTempWorkspace();
    const cap = createCaptureIO(["d"]);
    try {
      const res = await runYokerunCli(
        ["run", "test permission gating", "--mock", "--mode", "chat", "--cwd", cwd],
        { io: cap.io }
      );
      assert.equal(res.exitCode, 0);
      const stderrText = cap.err.join("");
      assert.match(stderrText, /\[policy\] approval required for bash/);
      assert.match(stderrText, /\[policy\] decision -> reject/);
      assert.match(stderrText, /\[tool\] bash running/);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("resolves provider-namespaced models (anthropic/, google/, openai/) to native profiles", async () => {
    const claude = await runYokerunCli(["model", "probe", "anthropic/claude-sonnet-4-5", "--json"]);
    assert.equal(claude.exitCode, 0);
    assert.equal((claude.data as any).wire, "anthropic");
    assert.equal((claude.data as any).promptCaching, "explicit");
    assert.equal((claude.data as any).toolCalling, "native");

    const gemini = await runYokerunCli(["model", "probe", "google/gemini-2.5-pro", "--json"]);
    assert.equal(gemini.exitCode, 0);
    assert.equal((gemini.data as any).wire, "gemini");
    assert.equal((gemini.data as any).contextWindow, 1_000_000);

    const openai = await runYokerunCli(["model", "probe", "openai/gpt-4.1", "--json"]);
    assert.equal(openai.exitCode, 0);
    assert.equal((openai.data as any).toolCalling, "native");
    assert.equal((openai.data as any).promptCaching, "automatic");
  });

  it("records real git checkpoints on task runs and supports `-p` and `--continue`", async () => {
    const cwd = makeTempWorkspace(true);
    try {
      const cap1 = createCaptureIO();
      const r1 = await runYokerunCli(
        ["-p", "Initial task", "--mock", "--mode", "task", "--cwd", cwd, "--json"],
        { io: cap1.io }
      );
      assert.equal(r1.exitCode, 0);
      const ndjsonLines = cap1.out.join("").trim().split("\n").filter(Boolean);
      const lastLine = JSON.parse(ndjsonLines[ndjsonLines.length - 1]!);
      assert.equal(lastLine.type, "run.summary");
      const sessionId = lastLine.sessionId as string;

      const cpRes = await runYokerunCli(["sessions", "checkpoints", sessionId, "--cwd", cwd, "--json"]);
      assert.equal(cpRes.exitCode, 0);
      const cps = (cpRes.data as { checkpoints: Array<{ sha: string }> }).checkpoints;
      assert.ok(cps.length >= 1, "Expected automatic git checkpoint to be recorded");

      // Continue latest session with `-c`
      const cap2 = createCaptureIO();
      const r2 = await runYokerunCli(
        ["run", "Follow-up turn", "--mock", "--mode", "chat", "-c", "--cwd", cwd, "--json"],
        { io: cap2.io }
      );
      assert.equal(r2.exitCode, 0);
      assert.equal((r2.data as any).sessionId, sessionId);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("processes multi-line commands in `yoke chat` REPL without dropping lines", async () => {
    const cwd = makeTempWorkspace();
    const cap = createCaptureIO(["/help", "/model mock/demo", "Hello REPL", "/exit"]);
    try {
      const res = await runYokerunCli(["chat", "--mock", "--cwd", cwd], { io: cap.io });
      assert.equal(res.exitCode, 0);
      const out = cap.out.join("");
      assert.match(out, /Slash commands:/);
      assert.match(out, /Active model set to mock\/demo/);
      assert.match(out, /\[yokerun:mock\]/);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("serves ACP v1 stdio with non-empty sessionId on updates plus session/load and session/close", async () => {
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
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/prompt", params: { text: "Hello ACP" } }) + "\n");
    input.end();

    try {
      await serverPromise;
      const parsed = lines.map((l) => JSON.parse(l));
      const initMsg = parsed.find((m) => m.id === 1);
      const updateMsg = parsed.find((m) => m.method === "session/update");
      const promptMsg = parsed.find((m) => m.id === 2);

      assert.equal(initMsg?.result?.protocolVersion, 1);
      assert.equal(initMsg?.result?.agentCapabilities?.loadSession, true);
      assert.ok(updateMsg?.params?.sessionId, "session/update must include non-empty sessionId");
      assert.equal(updateMsg?.params?.sessionId, promptMsg?.result?.sessionId);
      assert.equal(promptMsg?.result?.phase, "completed");

      // Now verify session/load replays history
      const input2 = new PassThrough();
      const output2 = new PassThrough();
      const lines2: string[] = [];
      output2.on("data", (chunk) => {
        for (const line of String(chunk).split("\n").filter(Boolean)) lines2.push(line);
      });
      const p2 = runAcpStdioServer(runtime, { input: input2, output: output2, mock: true });
      input2.write(
        JSON.stringify({ jsonrpc: "2.0", id: 10, method: "session/load", params: { sessionId: promptMsg.result.sessionId } }) + "\n"
      );
      input2.write(JSON.stringify({ jsonrpc: "2.0", id: 11, method: "session/close" }) + "\n");
      input2.end();
      await p2;

      const parsed2 = lines2.map((l) => JSON.parse(l));
      const loadRes = parsed2.find((m) => m.id === 10);
      const closeRes = parsed2.find((m) => m.id === 11);
      assert.ok((loadRes?.result?.messageCount ?? 0) >= 2);
      assert.equal(closeRes?.result?.closed, true);
    } finally {
      await runtime.dispose();
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});
