import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  createInitialRunState,
  LayeredContextManager,
  planContextBudget,
  resolveModelProfile,
} from "@yokerun/core";
import type { Message } from "@yokerun/sdk";
import {
  discoverModelContextLimits,
  runRustContextPlan,
  YokerunRuntime,
} from "@yokerun/runtime";
import { runYokerunCli } from "@yokerun/cli";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeToolMsg(id: string, callId: string, tool: string, output: string, error?: string): Message {
  return {
    info: { id, role: "assistant" },
    createdAt: Date.now(),
    parts: [
      {
        type: "tool",
        callId,
        tool,
        state: "completed",
        input: { path: "src/app.ts" },
        output,
        error,
      },
    ],
  };
}

describe("Yokerun v1.4 Features (Cloudflare Code Mode, Dynamic 200k-1M+ Context Engine & Rust Engine)", () => {
  it("scales context budgets proportionally across 32k, 200k, 1M, and 2M with Rust/TS 1:1 parity", () => {
    const repoRoot = process.cwd();
    for (const window of [32_000, 128_000, 200_000, 400_000, 1_000_000, 2_000_000]) {
      const req = {
        limits: { contextWindow: window },
        measuredAnchorTokens: Math.floor(window * 0.5),
        unmeasuredDeltaTokens: 1_000,
        toolOutputs: [
          { callId: "t1", tool: "read_file", tokens: Math.floor(window * 0.15) },
          { callId: "t2", tool: "edit", tokens: Math.floor(window * 0.08) },
          { callId: "t3", tool: "read_file", tokens: Math.floor(window * 0.18) },
        ],
      };
      const tsPlan = planContextBudget(req);
      const { plan: rustPlan, engine } = runRustContextPlan(req, repoRoot);

      assert.equal(engine, "rust", "Expected native Rust yokerun-sandboxd context-plan binary to execute");
      assert.deepEqual(rustPlan, tsPlan, `Rust and TS context plans diverged for window=${window}`);
      assert.equal(rustPlan.workingWindow, window);
      assert.equal(rustPlan.reserveTokens, Math.floor(window * 0.15));
      assert.equal(rustPlan.pruneProtectBudget, Math.floor(window * 0.2));
      assert.equal(rustPlan.pruneMinReclaim, Math.floor(window * 0.05));
    }
  });

  it("discovers live model context and input limits from /models without hardcoding", async () => {
    const server = http.createServer((req, res) => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              {
                id: "custom-1m-model",
                context_length: 1_048_576,
                max_input_tokens: 512_000,
                max_output_tokens: 32_768,
              },
            ],
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");

    try {
      const discovered = await discoverModelContextLimits({
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        modelId: "custom/custom-1m-model",
      });
      assert.ok(discovered);
      assert.equal(discovered.contextWindow, 1_048_576);
      assert.equal(discovered.inputLimit, 512_000);

      const profile = resolveModelProfile("custom/custom-1m-model");
      assert.equal(profile.contextWindow, 1_048_576);
      assert.equal(profile.inputLimit, 512_000);

      const ctxMgr = new LayeredContextManager();
      // Working window = min(contextWindow=1_048_576, inputLimit=512_000) = 512_000
      assert.equal(ctxMgr.resolveContextWindow("custom/custom-1m-model"), 512_000);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("performs anchored metering, proportional tool-class pruning, and spill-to-disk without premature 1M amnesia", async () => {
    const ws = makeTempDir("yokerun-v14-ctx-");
    try {
      const bigRead = "A".repeat(120_000); // ~30k tokens
      const editOut = "E".repeat(40_000); // ~10k tokens
      const newestRead = "B".repeat(200_000); // ~50k tokens

      const msgs: Message[] = [
        { info: { id: "u1", role: "user" }, createdAt: Date.now(), parts: [{ type: "text", text: "Fix bug" }] },
        makeToolMsg("m1", "call_old_read", "read_file", bigRead),
        makeToolMsg("m2", "call_edit", "edit", editOut),
        makeToolMsg("m3", "call_new_read", "read_file", newestRead),
      ];

      // On 1M window: 90k total tool tokens < 200k protect budget -> nothing pruned!
      const mgr1M = new LayeredContextManager({ workspaceRoot: ws, contextWindow: 1_000_000 });
      const res1M = mgr1M.pruneToolOutputsByBudget(msgs, 1_000_000);
      assert.equal(res1M.prunedCallIds.length, 0);

      // On 200k window: protect budget = 40k, protected class (edit) = 80k.
      // Newest read (50k) fills 40k, edit (10k) stays within 80k protected class, old read (30k) is pruned & spilled!
      const mgr200k = new LayeredContextManager({ workspaceRoot: ws, contextWindow: 200_000 });
      const res200k = mgr200k.pruneToolOutputsByBudget(msgs, 200_000);
      assert.deepEqual(res200k.prunedCallIds, ["call_old_read"]);
      assert.ok(fs.existsSync(path.join(ws, ".yokerun", "outputs", "call_old_read.txt")));

      // Verify anchored token metering: measured (50_000) + delta of 1 new message (~25 tokens)
      mgr200k.recordMeasuredUsage("openai/gpt-4.1", { inputTokens: 40_000, cacheReadTokens: 8_000, outputTokens: 2_000 }, msgs.length);
      const msgsPlusOne: Message[] = [
        ...msgs,
        { info: { id: "u2", role: "user" }, createdAt: Date.now(), parts: [{ type: "text", text: "X".repeat(100) }] },
      ];
      const anchored = mgr200k.estimateAnchoredTokens("openai/gpt-4.1", "sys", msgsPlusOne);
      assert.ok(anchored >= 50_020 && anchored <= 50_100, `Unexpected anchored estimate: ${anchored}`);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  it("runs Cloudflare-style Code Mode: TypeScript API generation, multi-call RPC chaining, and PreToolUse hook blocking", async () => {
    const ws = makeTempDir("yokerun-v14-cm-");
    fs.writeFileSync(path.join(ws, "alpha.txt"), "hello-alpha", "utf8");
    fs.writeFileSync(path.join(ws, "beta.txt"), "hello-beta", "utf8");

    try {
      const runtime = new YokerunRuntime({
        workspaceRoot: ws,
        mock: true,
        configOverrides: { codeMode: "all" },
      });

      // 1. Check TypeScript API schema generation & search
      const schema = runtime.codeMode.generateTypeScriptApi({ namespace: "workspace", query: "read" });
      assert.ok(schema.typescript.includes("declare const codemode:"));
      assert.ok(schema.typescript.includes("read_file"));
      assert.ok(schema.namespaces.includes("workspace"));

      // 2. Check listTools hides raw MCP tools and exposes codemode_search + codemode_execute
      const state = createInitialRunState({
        runId: "r_cm",
        sessionId: "s_cm",
        tenantId: "local",
        model: "mock/demo",
        mode: "task",
      });
      const listed = runtime.toolRouter.listTools(state).map((t) => t.name);
      assert.ok(listed.includes("codemode_search"));
      assert.ok(listed.includes("codemode_execute"));

      // 3. Chain write + read workspace RPC calls inside isolated sandbox in a single turn
      const execRes = await runtime.codeMode.executeCode(
        `
        await codemode.workspace.write_file({ path: "cm_alpha.txt", content: "hello-alpha" });
        await codemode.workspace.write_file({ path: "cm_beta.txt", content: "hello-beta" });
        const a: any = await codemode.workspace.read_file({ path: "cm_alpha.txt" });
        const b: any = await codemode.workspace.read_file({ path: "cm_beta.txt" });
        const combined = String(a?.content ?? JSON.stringify(a)) + "|" + String(b?.content ?? JSON.stringify(b));
        console.log("COMBINED:", combined);
        return { ok: true, combined };
        `,
        {
          tenantId: "local",
          sessionId: "s_cm",
          runId: "r_cm",
          workspaceRoot: ws,
          state,
        }
      );
      assert.equal(execRes.ok, true, `Code Mode execution failed: ${execRes.error}`);
      assert.equal(execRes.rpcCalls.length, 4);
      assert.ok(execRes.logs.some((l) => l.includes("hello-alpha") && l.includes("hello-beta")));

      // 4. Verify PreToolUse hook blocks RPC calls inside Code Mode
      const blockedRuntime = new YokerunRuntime({
        workspaceRoot: ws,
        mock: true,
        configOverrides: {
          codeMode: "all",
          hooks: {
            PreToolUse: [{ command: "exit 1", blockOnFail: true, matchTool: "read_file" }],
          },
        },
      });
      const blockedRes = await blockedRuntime.codeMode.executeCode(
        `return await codemode.workspace.read_file({ path: "alpha.txt" });`,
        { tenantId: "local", sessionId: "s_cm", runId: "r_cm", workspaceRoot: ws, state }
      );
      assert.equal(blockedRes.ok, false);
      assert.ok((blockedRes.error ?? "").includes("Blocked by PreToolUse hook"));
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  it("isolates Code Mode sandbox against process/fs/fetch/eval escapes and terminates infinite loops", async () => {
    const ws = makeTempDir("yokerun-v14-sec-");
    try {
      const runtime = new YokerunRuntime({
        workspaceRoot: ws,
        mock: true,
        configOverrides: { codeMode: "all" },
      });
      const state = createInitialRunState({
        runId: "r_sec",
        sessionId: "s_sec",
        tenantId: "local",
        model: "mock/demo",
        mode: "task",
      });
      const ctx = { tenantId: "local", sessionId: "s_sec", runId: "r_sec", workspaceRoot: ws, state };

      // Ambient authority checks
      const escapeRes = await runtime.codeMode.executeCode(
        `
        const hasProcess = typeof process !== "undefined";
        const hasRequire = typeof require !== "undefined";
        const hasFetch = typeof fetch !== "undefined";
        let evalBlocked = false;
        try { Function("return 1")(); } catch { evalBlocked = true; }
        return { hasProcess, hasRequire, hasFetch, evalBlocked };
        `,
        ctx
      );
      assert.equal(escapeRes.ok, true, escapeRes.error);
      assert.deepEqual(escapeRes.result, {
        hasProcess: false,
        hasRequire: false,
        hasFetch: false,
        evalBlocked: true,
      });

      // Infinite loop timeout termination
      const loopRes = await runtime.codeMode.executeCode(`while (true) {}`, ctx, { timeoutMs: 600 });
      assert.equal(loopRes.ok, false);
      assert.ok((loopRes.error ?? "").includes("timed out"));
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  it("exposes `yoke context plan` and `yoke codemode schema` CLI commands", async () => {
    const ws = makeTempDir("yokerun-v14-cli-");
    try {
      const ctxOut = await runYokerunCli(["context", "plan", "--window", "1000000", "--measured", "250000", "--json"], { cwd: ws });
      assert.equal(ctxOut.exitCode, 0);
      const parsed = JSON.parse(ctxOut.stdout) as { workingWindow: number; pruneProtectBudget: number; shouldCompact: boolean };
      assert.equal(parsed.workingWindow, 1_000_000);
      assert.equal(parsed.pruneProtectBudget, 200_000);
      assert.equal(parsed.shouldCompact, false);

      const cmOut = await runYokerunCli(["codemode", "schema", "--mode", "all", "--json"], { cwd: ws });
      assert.equal(cmOut.exitCode, 0);
      const cmParsed = JSON.parse(cmOut.stdout) as { typescript: string; namespaces: string[] };
      assert.ok(cmParsed.typescript.includes("declare const codemode:"));
      assert.ok(cmParsed.namespaces.includes("workspace"));
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });
});
