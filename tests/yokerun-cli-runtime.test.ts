import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import {
  SandboxBackendRouter,
  YokerunRuntime,
  locateLandlockBinary,
  runWorkspaceReviewer,
} from "@yokerun/runtime";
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

  it("processes multi-line commands in `yoke chat` REPL including /verify and /compact", async () => {
    const cwd = makeTempWorkspace(true);
    fs.mkdirSync(path.join(cwd, ".yokerun"), { recursive: true });
    fs.writeFileSync(
      path.join(cwd, ".yokerun", "verify.json"),
      JSON.stringify({ commands: ['node -e "process.exit(0)"'] }),
      "utf8"
    );
    execSync('git add -A && git commit -q -m "add verify config"', { cwd });

    const cap = createCaptureIO([
      "/help",
      "/model mock/demo",
      "Turn 1",
      "Turn 2",
      "Turn 3",
      "/verify",
      "/compact",
      "/exit",
    ]);
    try {
      const res = await runYokerunCli(["chat", "--mock", "--cwd", cwd], { io: cap.io });
      assert.equal(res.exitCode, 0);
      const out = cap.out.join("");
      assert.match(out, /Slash commands:/);
      assert.match(out, /Active model set to mock\/demo/);
      assert.match(out, /\[yokerun:mock\]/);
      assert.match(out, /Verification: PASS/i);
      assert.match(out, /Compacted session \(\d+ -> \d+ messages\)/i);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("runs `yoke verify` pass, fail, and detects test tampering via reviewer", async () => {
    const cwd = makeTempWorkspace(true);
    fs.mkdirSync(path.join(cwd, ".yokerun"), { recursive: true });
    fs.writeFileSync(
      path.join(cwd, ".yokerun", "verify.json"),
      JSON.stringify({ commands: ['node -e "console.log(42)"'] }),
      "utf8"
    );
    fs.writeFileSync(path.join(cwd, "app.test.ts"), 'test("works", () => { expect(1).toBe(1); });\n', "utf8");
    execSync('git add -A && git commit -q -m "add test and verify"', { cwd });

    try {
      // 1. Clean pass
      const passRes = await runYokerunCli(["verify", "--cwd", cwd, "--json"]);
      assert.equal(passRes.exitCode, 0);
      assert.equal((passRes.data as any).verification.passed, true);
      assert.equal((passRes.data as any).review.tamperingDetected, false);

      // 2. Failing command override
      const failRes = await runYokerunCli(["verify", "--cmd", 'node -e "process.exit(2)"', "--cwd", cwd, "--json"]);
      assert.equal(failRes.exitCode, 1);
      assert.equal((failRes.data as any).verification.passed, false);

      // 3. Test tampering detection (skipping a test in git diff HEAD)
      fs.writeFileSync(path.join(cwd, "app.test.ts"), 'test.skip("works", () => { expect(1).toBe(1); });\n', "utf8");
      const review = runWorkspaceReviewer(cwd);
      assert.equal(review.tamperingDetected, true);
      assert.equal(review.verdict, "fail");
      assert.ok(review.issues.length > 0);

      const tamperCli = await runYokerunCli(["verify", "--cwd", cwd, "--json"]);
      assert.equal(tamperCli.exitCode, 1);
      assert.equal((tamperCli.data as any).review.tamperingDetected, true);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("routes Rust yokerun-sandboxd backend via SandboxBackendRouter and fails closed on unconfigured Modal", async () => {
    const cwd = makeTempWorkspace();
    const router = new SandboxBackendRouter();
    const prevAllow = process.env.YOKERUN_SANDBOXD_ALLOW_UNCONFINED;
    try {
      // Modal must fail closed with an actionable message
      await assert.rejects(
        () =>
          router.create("modal", {
            sessionId: "sess-modal",
            runId: "run-test", workspace: { kind: "local", hostPath: cwd, path: cwd }, policy: { version: 1 as const, runId: "run-default", phase: "agent" as const, network: { mode: "none" as const, allowedDomains: [], allowedMethods: [], deniedResolvedAddresses: [], headerInjectionRules: [] }, filesystem: { denyRead: [], allowRead: [cwd], allowWrite: [cwd], mandatoryDeny: [] } },
          }),
        /Modal sandbox backend requires/
      );

      // Real Rust yokerun-sandboxd binary test (when compiled on Linux)
      const bin = locateLandlockBinary();
      if (process.platform === "linux" && bin) {
        let created: { id: string; osEnforced: boolean };
        try {
          created = await router.create("landlock", {
            sessionId: "sess-ll",
            runId: "run-test", workspace: { kind: "local", hostPath: cwd, path: cwd }, policy: { version: 1 as const, runId: "run-default", phase: "agent" as const, network: { mode: "none" as const, allowedDomains: [], allowedMethods: [], deniedResolvedAddresses: [], headerInjectionRules: [] }, filesystem: { denyRead: [], allowRead: [cwd], allowWrite: [cwd], mandatoryDeny: [] } },
          });
        } catch (err) {
          // Container kernels without Landlock ABI v3 LSM enabled must fail closed unless explicitly allowed
          assert.match(String(err), /Landlock is not fully enforced/);
          process.env.YOKERUN_SANDBOXD_ALLOW_UNCONFINED = "1";
          created = await router.create("landlock", {
            sessionId: "sess-ll",
            runId: "run-test", workspace: { kind: "local", hostPath: cwd, path: cwd }, policy: { version: 1 as const, runId: "run-default", phase: "agent" as const, network: { mode: "none" as const, allowedDomains: [], allowedMethods: [], deniedResolvedAddresses: [], headerInjectionRules: [] }, filesystem: { denyRead: [], allowRead: [cwd], allowWrite: [cwd], mandatoryDeny: [] } },
          });
        }

        assert.match(created.id, /^ll_/);

        const health = await router.request(created.id, "GET", "/health");
        assert.equal(health.status, 200);
        assert.equal(health.body.ok, true);

        const execRes = await router.request(created.id, "POST", "/exec", {
          command: "echo landlock-ok",
        });
        assert.equal(execRes.status, 200);
        assert.equal(execRes.body.exitCode, 0);
        assert.match(String(execRes.body.stdout ?? ""), /landlock-ok/);

        const destroyed = await router.destroy(created.id);
        assert.equal(destroyed, true);
      }
    } finally {
      if (prevAllow === undefined) {
        delete process.env.YOKERUN_SANDBOXD_ALLOW_UNCONFINED;
      } else {
        process.env.YOKERUN_SANDBOXD_ALLOW_UNCONFINED = prevAllow;
      }
      await router.destroyAll();
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("compacts session history via `yoke sessions compact <id>`", async () => {
    const cwd = makeTempWorkspace();
    try {
      const cap1 = createCaptureIO();
      const r1 = await runYokerunCli(["run", "Turn 1", "--mock", "--mode", "chat", "--cwd", cwd, "--json"], {
        io: cap1.io,
      });
      const sessionId = (r1.data as any).sessionId as string;
      const cap2 = createCaptureIO();
      await runYokerunCli(["run", "Turn 2", "--mock", "--mode", "chat", "--session", sessionId, "--cwd", cwd, "--json"], {
        io: cap2.io,
      });
      const cap3 = createCaptureIO();
      await runYokerunCli(["run", "Turn 3", "--mock", "--mode", "chat", "--session", sessionId, "--cwd", cwd, "--json"], {
        io: cap3.io,
      });

      const compactRes = await runYokerunCli(["sessions", "compact", sessionId, "--cwd", cwd, "--json"]);
      assert.equal(compactRes.exitCode, 0);
      assert.equal((compactRes.data as any).compacted, true);
      assert.ok((compactRes.data as any).beforeCount >= 6);
      assert.ok((compactRes.data as any).afterCount < (compactRes.data as any).beforeCount);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("runs deterministic live eval suites (`yoke eval --live` and `yoke eval --file`)", async () => {
    const cwd = makeTempWorkspace();
    const suiteFile = path.join(cwd, "custom.eval.jsonl");
    fs.writeFileSync(
      suiteFile,
      JSON.stringify({
        id: "custom-pass",
        objective: "Verify project sanity",
        title: "Custom sanity", verifyCommand: 'node -e "process.exit(0)"',
      }) + "\n",
      "utf8"
    );

    try {
      const liveRes = await runYokerunCli(["eval", "--live", "--mock", "--k", "1", "--cwd", cwd, "--json"]);
      assert.equal(liveRes.exitCode, 0);
      assert.ok((liveRes.data as any).cases.length >= 2);
      assert.equal(typeof (liveRes.data as any).passAt1Rate, "number");
      assert.equal(typeof (liveRes.data as any).passHatKRate, "number");

      const fileRes = await runYokerunCli(["eval", "--file", suiteFile, "--mock", "--k", "1", "--cwd", cwd, "--json"]);
      assert.equal(fileRes.exitCode, 0);
      assert.equal((fileRes.data as any).cases.length, 1);
      assert.equal((fileRes.data as any).passAt1Rate, 1);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("serves ACP v1 stdio with sessionId, session/load, session/close, and mcpServers passthrough", async () => {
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
    input.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "session/new",
        params: {
          mcpServers: [{ name: "missing-mcp", command: "nonexistent-mcp-binary-yokerun-test" }],
        },
      }) + "\n"
    );
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { text: "Hello ACP" } }) + "\n");
    input.end();

    try {
      await serverPromise;
      const parsed = lines.map((l) => JSON.parse(l));
      const initMsg = parsed.find((m) => m.id === 1);
      const newMsg = parsed.find((m) => m.id === 2);
      const updateMsg = parsed.find((m) => m.method === "session/update");
      const promptMsg = parsed.find((m) => m.id === 3);

      assert.equal(initMsg?.result?.protocolVersion, 1);
      assert.equal(initMsg?.result?.agentCapabilities?.loadSession, true);
      assert.equal(initMsg?.result?.agentCapabilities?.mcpCapabilities?.stdio, true);
      assert.ok(newMsg?.result?.sessionId);
      assert.equal(Array.isArray(newMsg?.result?.mcpServers), true);
      assert.equal(newMsg?.result?.mcpServers[0]?.name, "missing-mcp");
      assert.equal(newMsg?.result?.mcpServers[0]?.connected, false);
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
